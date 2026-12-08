import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

/**
 * Round 93 (events/journal core, docs/superpowers/specs/2026-12-08-events-journal-core-design.md §4):
 * nested transactions are savepoints, the export runs after the outermost COMMIT, and the export
 * watermark rides the next transaction. Each crash window must end where import already heals it.
 */
const at = 1_735_689_600_000;
const from = { id: "cli:1", address: "cli@h1", host: "h1" };
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const home = () => { const d = mkdtempSync(join(tmpdir(), "cafe-core-")); dirs.push(d); return d; };

const created = (threadId = "t1", orderId = "o1"): ThreadEnvelope => ({
  eventId: `${orderId}-created`, threadId, orderId, host: "h1", at,
  event: { type: "order.created", order: { orderId, threadId, kind: "order", from, body: "q", createdAt: at, turn: 1, chain: [], depth: 0, history: [] } },
} as ThreadEnvelope);
const replied = (i: number, threadId = "t1", orderId = "o1"): ThreadEnvelope => ({
  eventId: `${orderId}-r${i}`, threadId, orderId, host: "h1", at: at + i,
  event: { type: "order.replied", agentId: "a", text: `answer ${i}`, final: false },
} as ThreadEnvelope);

const dbOf = (store: Store) => (store as unknown as { db: DatabaseSync }).db;
const exportSeqRow = (store: Store, threadId = "t1") =>
  (dbOf(store).prepare("SELECT export_seq FROM journal_export WHERE thread_id = ?").get(threadId) as { export_seq: number } | undefined)?.export_seq;
const ids = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as ThreadEnvelope).eventId);

describe("events/journal core (Round 93)", () => {
  it("exports only after the outermost transaction commits, and never after a rollback", () => {
    const store = new Store(home());
    const file = store.threadFile("t1", at);
    store.transaction(() => {
      store.appendEvent(file, created());
      expect(() => readFileSync(file)).toThrow(); // nothing exported inside the open transaction
    });
    expect(ids(file)).toEqual(["o1-created"]);
    expect(() => store.transaction(() => {
      store.appendEvent(file, replied(1));
      throw new Error("later step failed");
    })).toThrow("later step failed");
    expect(ids(file)).toEqual(["o1-created"]);
    expect(store.findEventById(file, "o1-r1")).toBeUndefined();
    // The backlog counter did not move for the rolled-back row (review I2).
    expect(store.eventsMetrics().exportLagSeq).toBe(0);
    store.close();
  });

  it("rolls a failed nested step back to its savepoint and keeps the outer writes", () => {
    const store = new Store(home());
    const file = store.threadFile("t1", at);
    let after = 0;
    store.transaction(() => {
      store.appendEvent(file, created());
      try {
        store.transaction(() => {
          store.appendEvent(file, replied(1));
          store.afterCommit(() => { after++; });
          throw new Error("best-effort step failed");
        });
      } catch { /* swallowed, like the search index */ }
    });
    expect(after).toBe(0);
    expect(store.findEventById(file, "o1-created")).toBeDefined();
    expect(store.findEventById(file, "o1-r1")).toBeUndefined();
    expect(ids(file)).toEqual(["o1-created"]);
    store.close();
  });

  it("folds the export watermark into the next transaction and flushes it on close", () => {
    const dir = home();
    const store = new Store(dir);
    const file = store.threadFile("t1", at);
    store.appendEvent(file, created());
    // Written to the file, not yet to the row: the next transaction carries it.
    expect(exportSeqRow(store)).toBe(0);
    store.appendEvent(file, replied(1));
    expect(exportSeqRow(store)).toBe(1);
    store.close();
    const reopened = new Store(dir);
    expect(exportSeqRow(reopened)).toBe(2);
    expect(reopened.eventsMetrics().externalAppends).toBe(0);
    reopened.close();
  });

  it("heals a watermark lost in a crash by one idempotent re-import, with no duplicate line", () => {
    const dir = home();
    const store = new Store(dir);
    const file = store.threadFile("t1", at);
    store.appendEvent(file, created());
    store.appendEvent(file, replied(1));
    // Crash: the process dies with a pending watermark (no close(), no flush).
    store.appendFds.closeAll();
    dbOf(store).close();
    const reopened = new Store(dir);
    expect(exportSeqRow(reopened)).toBe(1);
    reopened.appendEvent(file, replied(2));
    expect(ids(file)).toEqual(["o1-created", "o1-r1", "o1-r2"]);
    expect(reopened.readEvents(file).map((e) => e.eventId)).toEqual(["o1-created", "o1-r1", "o1-r2"]);
    reopened.close();
    const third = new Store(dir);
    expect(exportSeqRow(third)).toBe(3);
    expect(third.eventsMetrics().exportLagSeq).toBe(0);
    third.close();
  });

  it("does not duplicate lines when a second Store appends while a watermark is pending", () => {
    const dir = home();
    const daemon = new Store(dir);
    const file = daemon.threadFile("t1", at);
    daemon.appendEvent(file, created());
    daemon.appendEvent(file, replied(1)); // pending watermark: seq 2
    const cli = new Store(dir);
    cli.appendEvent(file, replied(2));
    cli.close();
    daemon.appendEvent(file, replied(3));
    daemon.close();
    expect(ids(file)).toEqual(["o1-created", "o1-r1", "o1-r2", "o1-r3"]);
    const check = new Store(dir);
    expect(check.readEvents(file).map((e) => e.eventId)).toEqual(["o1-created", "o1-r1", "o1-r2", "o1-r3"]);
    check.close();
  });

  it("forgets a deleted Thread's pending watermark, so a recreated Thread exports again", () => {
    const store = new Store(home());
    const file = store.threadFile("t1", at);
    store.putThread({ threadId: "t1", orderId: "o1", file, status: "working", channel: "default", createdAt: at, lastActivityAt: at, from, replies: [], declines: [], turns: 1, kind: "order", targets: [], summary: "q", summaryTurn: 1 } as never);
    store.appendEvent(file, created());
    store.appendEvent(file, replied(1));
    store.deleteThreads([{ threadId: "t1", file } as never]);
    store.appendEvent(file, created());
    expect(ids(file)).toEqual(["o1-created"]);
    store.close();
  });
});
