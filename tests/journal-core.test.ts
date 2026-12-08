import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

/**
 * Round 93 (events/journal core, docs/superpowers/specs/2026-12-08-events-journal-core-design.md §4):
 * nested transactions are savepoints and the export runs after the outermost COMMIT. Round 95: the
 * export is the one-way mirror; its crash windows are covered by `journal-mirror.test.ts`.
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

const ids = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as ThreadEnvelope).eventId);

describe("events/journal core (Round 93)", () => {
  it("exports only after the outermost transaction commits, and never after a rollback", async () => {
    const store = new Store(home());
    const file = store.threadFile("t1", at);
    store.transaction(() => {
      store.appendEvent(file, created());
      expect(() => readFileSync(file)).toThrow(); // nothing exported inside the open transaction
    });
    await store.drainJournal();
    expect(ids(file)).toEqual(["o1-created"]);
    expect(() => store.transaction(() => {
      store.appendEvent(file, replied(1));
      throw new Error("later step failed");
    })).toThrow("later step failed");
    await store.drainJournal();
    expect(ids(file)).toEqual(["o1-created"]);
    expect(store.findEventById(file, "o1-r1")).toBeUndefined();
    // The backlog counter did not move for the rolled-back row (review I2).
    expect(store.eventsMetrics().exportLagSeq).toBe(0);
    store.close();
  });

  it("rolls a failed nested step back to its savepoint and keeps the outer writes", async () => {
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
    await store.drainJournal();
    expect(ids(file)).toEqual(["o1-created"]);
    store.close();
  });
});
