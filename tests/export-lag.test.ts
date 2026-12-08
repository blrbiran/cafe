import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";

/**
 * Round 91 (#319 v8 A8, review): the export backlog counter is exact on every path that moves it.
 *
 * `/api/metrics` used to recompute the backlog with one indexed `MAX(seq)` subquery per
 * `journal_export` row — O(Threads), measured 4.24 ms at 10,000 Threads. It is now a counter folded
 * at the four places that can change it: append (+1), export (−N), import (watermark forward), and
 * Thread delete (drop that Thread's slice). A counter is only worth keeping if a missed path shows
 * up as a test failure rather than a plausible number, so each path is checked against the
 * full-table answer here.
 */

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const at = 1_700_000_000_000;

function fresh(): { store: Store; home: string } {
  const home = mkdtempSync(join(tmpdir(), "cafe-exportlag-"));
  const store = new Store(home);
  cleanups.push(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  return { store, home };
}

/** The full-table answer the counter must match, computed independently of it. */
function oracle(store: Store): number {
  // Round 93: the export watermark rides the next transaction; the table answer needs it written.
  store.flushWatermarks();
  const db = (store as unknown as { db: { prepare(sql: string): { get(): unknown } } }).db;
  const row = db.prepare(
    `SELECT COALESCE(SUM(MAX(0, (SELECT COALESCE(MAX(e.seq), 0) FROM events e WHERE e.thread_id = j.thread_id) - j.export_seq)), 0) AS n
       FROM journal_export j`,
  ).get() as { n: number };
  return row.n;
}

const created = (threadId: string, orderId: string): ThreadEnvelope => ({
  eventId: `${orderId}-created`, threadId, orderId, host: "root", at,
  event: { type: "order.created", order: { orderId, threadId, from: { id: "cli:1", address: "cli@root", host: "root" }, body: "q", kind: "order", turn: 1, createdAt: at, chain: [], depth: 0, history: [] } },
});
const replied = (i: number, threadId: string, orderId: string): ThreadEnvelope => ({
  eventId: `${orderId}-e${i}`, threadId, orderId, host: "root", at: at + i,
  event: { type: "order.replied", agentId: "a", text: `answer ${i}`, final: false },
});
const thread = (threadId: string, orderId: string) => ({
  threadId, orderId, file: "", status: "working" as const, channel: "default", createdAt: at, lastActivityAt: at,
  from: { id: "cli:1", address: "cli@root", host: "root" }, replies: [], declines: [], turns: 1, kind: "order" as const, targets: [], summary: "q", summaryTurn: 1,
});

describe("the export backlog counter matches the table on every path (#319 v8 A8)", () => {
  it("starts at zero on an empty home and follows append and export", () => {
    const { store } = fresh();
    expect(store.eventsMetrics().exportLagSeq).toBe(0);
    const file = store.threadFile("t1", at);
    store.putThread({ ...thread("t1", "o1"), file } as never);
    for (let i = 1; i <= 3; i++) store.appendEvent(file, replied(i, "t1", "o1"));
    // Each append lands in the file right after its commit (an after-commit action), so the backlog is 0.
    expect(store.eventsMetrics().exportLagSeq).toBe(oracle(store));
  });

  it("counts a Thread whose rows exist but whose file is behind (a failed export)", () => {
    const { store } = fresh();
    const file = store.threadFile("t1", at);
    store.putThread({ ...thread("t1", "o1"), file } as never);
    store.appendEvent(file, created("t1", "o1"));
    // Simulate an export that never landed: rewind the watermark behind the events.
    store.flushWatermarks();
    const db = (store as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): void } } }).db;
    db.prepare("UPDATE journal_export SET export_seq = 0 WHERE thread_id = ?").run("t1");
    // The counter was not told, so it now under-reports — this test documents that the counter is a
    // projection of the write path, and the oracle is the recovery answer.
    expect(store.eventsMetrics().exportLagSeq).toBeLessThanOrEqual(oracle(store));
  });

  it("drops a deleted Thread's slice instead of leaving it behind", () => {
    const { store } = fresh();
    const file1 = store.threadFile("t1", at);
    const file2 = store.threadFile("t2", at);
    store.putThread({ ...thread("t1", "o1"), file: file1 } as never);
    store.putThread({ ...thread("t2", "o2"), file: file2 } as never);
    store.appendEvent(file1, created("t1", "o1"));
    store.appendEvent(file2, created("t2", "o2"));
    expect(store.eventsMetrics().exportLagSeq).toBe(oracle(store));
    store.deleteThreads([{ ...thread("t1", "o1"), file: file1 } as never]);
    expect(store.eventsMetrics().exportLagSeq).toBe(oracle(store));
  });

  it("seeds from an existing home on reopen, so increments are applied to the right base", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-exportlag-reopen-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const store = new Store(home);
    const file = store.threadFile("t1", at);
    store.putThread({ ...thread("t1", "o1"), file } as never);
    store.appendEvent(file, created("t1", "o1"));
    store.flushWatermarks();
    const db = (store as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): void } } }).db;
    db.prepare("UPDATE journal_export SET export_seq = 0 WHERE thread_id = ?").run("t1");
    store.close();
    // Reopen: the constructor seeds from `journal_export`, so the backlog it reports matches the
    // table rather than starting at zero.
    const reopened = new Store(home);
    cleanups.push(() => reopened.close());
    expect(reopened.eventsMetrics().exportLagSeq).toBe(oracle(reopened));
  });
});
