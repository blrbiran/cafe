import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { openStore } from "./harness/store.ts";

/**
 * Round 91 (#319 v8 A2/A3): the write path no longer rescans or rewrites what did not change.
 *
 * Two derived facts are maintained inside `putThread`: the channel's activity columns and the
 * Thread's participant set. Both used to be recomputed on every metadata write — two full-channel
 * scans (1.7 ms) plus a DELETE of the whole participant set and one INSERT per id (1.7 ms), together
 * 77% of the 4.4 ms write at 2,000 Threads. Both are now incremental.
 *
 * A wall-clock assertion would be machine-dependent, so these tests pin the property that causes the
 * cost: which SQL statements run. A regression shows up as an extra `SELECT MAX(COALESCE(` or a
 * participant delete, not as a slow number on a fast machine.
 */

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const at = 1_700_000_000_000;

function fresh(): Store {
  const home = mkdtempSync(join(tmpdir(), "cafe-writepath-"));
  const store = openStore(home);
  cleanups.push(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  return store;
}

function thread(id: string, over: Partial<ThreadMeta> = {}): ThreadMeta {
  return {
    threadId: id, orderId: `o-${id}`, file: `/s/${id}.jsonl`, kind: "order",
    from: { id: "asker", address: "cli@solo", host: "solo" },
    targets: [], status: "working", channel: "default", createdAt: at, lastActivityAt: at,
    contentActivityAt: at, summary: id, summaryTurn: 1, turns: 1, replies: [], declines: [],
    ...over,
  } as ThreadMeta;
}

/** Wrap the Store's private db so every `prepare` call is recorded. */
function recorded(store: Store): { statements: string[]; restore: () => void } {
  const db = (store as unknown as { db: { prepare(sql: string): unknown } }).db;
  const original = db.prepare.bind(db);
  const statements: string[] = [];
  db.prepare = (sql: string) => { statements.push(sql); return original(sql); };
  return { statements, restore: () => { db.prepare = original; } };
}

const channelScan = (statements: string[]) => statements.filter((sql) => /MAX\(\s*COALESCE\(\s*last_activity/i.test(sql)).length;
const participantDelete = (statements: string[]) => statements.filter((sql) => /DELETE FROM thread_participants/i.test(sql)).length;

describe("the metadata write path is incremental (#319 v8 A2/A3)", () => {
  it("stamps a channel's activity instead of rescanning it", () => {
    const store = fresh();
    for (let i = 0; i < 50; i++) store.putThread(thread(`t${i}`));
    const { statements, restore } = recorded(store);
    try {
      // An activity bump on an existing Thread: the live path (a reply, a heartbeat).
      store.putThread(thread("t1", { lastActivityAt: at + 1_000, contentActivityAt: at + 1_000 }));
      expect(channelScan(statements), "steady-state write must not rescan the channel").toBe(0);
      // ...and the counter moved anyway.
      expect(store.threads.channelStats().find((c) => c.channel === "default")?.lastActivityAt).toBe(at + 1_000);
    } finally { restore(); }
  });

  it("still rescans when a Thread's activity moves BACKWARDS, so a lost maximum is not hidden", () => {
    const store = fresh();
    store.putThread(thread("t1", { lastActivityAt: at + 5_000, contentActivityAt: at + 5_000 }));
    store.putThread(thread("t2", { lastActivityAt: at + 2_000, contentActivityAt: at + 2_000 }));
    // The max holder now reports an older time (a delayed backfill re-projection).
    store.putThread(thread("t1", { lastActivityAt: at + 1_000, contentActivityAt: at + 1_000 }));
    // The channel's time must fall to t2's value, not stay pinned at t1's old maximum.
    expect(store.threads.channelStats()).toEqual(store.threads.channelStatsFromTable());
  });

  it("does not rewrite a participant set that did not change", () => {
    const store = fresh();
    const replies = [{ agentId: "a", address: "a@solo", text: "x", at }];
    store.putThread(thread("t1", { replies }));
    const { statements, restore } = recorded(store);
    try {
      store.putThread(thread("t1", { replies, status: "done", lastActivityAt: at + 1 }));
      expect(participantDelete(statements), "an unchanged set must not be rewritten").toBe(0);
    } finally { restore(); }
    expect(store.threads.list(200, { agent: "a@solo" }).map((t) => t.threadId)).toEqual(["t1"]);
  });

  it("writes only the difference when the participant set changes", () => {
    const store = fresh();
    const base = [{ agentId: "a", address: "a@solo", text: "x", at }];
    store.putThread(thread("t1", { replies: base }));
    store.putThread(thread("t1", { replies: [...base, { agentId: "b", address: "b@solo", text: "y", at }] }));
    expect(store.threads.list(200, { agent: "a@solo" }).map((t) => t.threadId)).toEqual(["t1"]);
    expect(store.threads.list(200, { agent: "b@solo" }).map((t) => t.threadId)).toEqual(["t1"]);
    // And removing a participant drops it.
    store.putThread(thread("t1", { replies: [{ agentId: "b", address: "b@solo", text: "y", at }] }));
    expect(store.threads.list(200, { agent: "a@solo" })).toHaveLength(0);
    expect(store.threads.list(200, { agent: "b@solo" }).map((t) => t.threadId)).toEqual(["t1"]);
  });
});

// Round 92 (#319 v9): SQLite rewrites every index that names an assigned column, changed or not, and
// `threads` has eleven secondary indexes. An activity bump that assigned all six indexed columns cost
// ~290 µs; assigning only what moved, in one transaction, is ~77 µs (measured, 2,000 Threads).
describe("a metadata write assigns only what changed, in one commit (#319 v9)", () => {
  it("updates the activity columns of an activity bump and nothing else indexed", () => {
    const store = fresh();
    store.putThread(thread("t1", { parentThreadId: "p", parentOrderId: "po" }));
    const { statements, restore } = recorded(store);
    try {
      store.putThread(thread("t1", { parentThreadId: "p", parentOrderId: "po", lastActivityAt: at + 1_000, contentActivityAt: at + 1_000 }));
    } finally { restore(); }
    const update = statements.find((sql) => /^UPDATE threads SET/.test(sql));
    expect(update).toBe("UPDATE threads SET meta = ?, last_activity = ?, content_activity = ? WHERE thread_id = ?");
    // Every column still matches a full rewrite of the row.
    const db = (store as unknown as { db: { prepare(sql: string): { get(...a: unknown[]): unknown } } }).db;
    expect(db.prepare("SELECT status, channel, last_activity, content_activity, parent_thread_id, parent_order_id FROM threads WHERE thread_id = ?").get("t1"))
      .toEqual({ status: "working", channel: "default", last_activity: at + 1_000, content_activity: at + 1_000, parent_thread_id: "p", parent_order_id: "po" });
  });

  it("moves a changed status, channel and parent, and runs as one transaction", () => {
    const store = fresh();
    store.putThread(thread("t1"));
    const db = (store as unknown as { db: { prepare(sql: string): { get(...a: unknown[]): unknown } } }).db;
    // Round 93: transaction control runs through the statement cache (`Store.control`).
    const prepare = db.prepare.bind(db);
    const begins: string[] = [];
    db.prepare = (sql: string) => { if (/^BEGIN/.test(sql)) begins.push(sql); return prepare(sql); };
    try {
      store.putThread(thread("t1", { status: "done", channel: "ops", parentThreadId: "p" }));
    } finally { db.prepare = prepare; }
    expect(begins).toHaveLength(1);
    expect(db.prepare("SELECT status, channel, parent_thread_id FROM threads WHERE thread_id = ?").get("t1"))
      .toEqual({ status: "done", channel: "ops", parent_thread_id: "p" });
    expect(store.threads.channelStats()).toEqual(store.threads.channelStatsFromTable());
  });
});
