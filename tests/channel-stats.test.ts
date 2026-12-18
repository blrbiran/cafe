import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { openStore } from "./harness/store.ts";

/**
 * Round 88 (#319 v6 P6.2): the per-channel counters are derived and rebuildable.
 *
 * A list request used to run a full-table GROUP BY over `threads`; the counters are now maintained by
 * `putThread`/`deleteThreads`. This test is the equivalence oracle: every mutation sequence is checked
 * against the full-table answer, so a missed bump shows up as a diff rather than a plausible number.
 */

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const at = 1_700_000_000_000;

function fresh(): { store: Store; close: () => void } {
  const home = mkdtempSync(join(tmpdir(), "cafe-chanstats-"));
  const store = openStore(home);
  const close = () => { store.close(); rmSync(home, { recursive: true, force: true }); };
  cleanups.push(close);
  return { store, close };
}

function thread(id: string, opts: Partial<ThreadMeta> & { channel?: string; status?: ThreadMeta["status"]; lastActivityAt?: number } = {}): ThreadMeta {
  return {
    threadId: id,
    orderId: `o-${id}`,
    file: join(tmpdir(), `${id}.jsonl`),
    status: "working",
    channel: "default",
    createdAt: at,
    lastActivityAt: at,
    contentActivityAt: at,
    from: { address: "cli@root", host: "root" },
    replies: [],
    declines: [],
    ...opts,
  } as ThreadMeta;
}

/** Sorted, because both sides must agree regardless of row order. */
const sorted = <T>(rows: T[], key: (row: T) => string) => [...rows].sort((a, b) => key(a).localeCompare(key(b)));

function expectCountersMatch(store: Store, label: string) {
  expect(sorted(store.threads.channelStats(), (r) => r.channel), label).toEqual(sorted(store.threads.channelStatsFromTable(), (r) => r.channel));
  const derived = [...store.threads.channelOutcomes()].sort(([a], [b]) => a.localeCompare(b));
  const oracle = [...store.threads.channelOutcomesFromTable()].sort(([a], [b]) => a.localeCompare(b));
  expect(derived, label).toEqual(oracle);
}

describe("channel counters stay equal to the table (#319 v6 P6.2)", () => {
  it("counts new Threads, status changes, activity bumps and deletes", () => {
    const { store } = fresh();
    store.putThread(thread("t1", { channel: "a" }));
    store.putThread(thread("t2", { channel: "a" }));
    store.putThread(thread("t3", { channel: "b", status: "done" }));
    expectCountersMatch(store, "after inserts");

    // Same Thread, new status: one bucket down, one up, count unchanged.
    store.putThread(thread("t1", { channel: "a", status: "failed" }));
    expectCountersMatch(store, "after status change");

    // Activity moves forward; an older timestamp must not drag it back.
    store.putThread(thread("t2", { channel: "a", lastActivityAt: at + 5_000, contentActivityAt: at + 5_000 }));
    store.putThread(thread("t2", { channel: "a", lastActivityAt: at + 1_000, contentActivityAt: at + 1_000 }));
    expectCountersMatch(store, "after activity bump");

    // A Thread moving channels is removed from one row and added to another.
    store.putThread(thread("t3", { channel: "a", status: "done" }));
    expectCountersMatch(store, "after channel move");

    store.deleteThreads([thread("t1", { channel: "a", status: "failed" })]);
    expectCountersMatch(store, "after delete");
  });

  it("rebuilds the counters from the table and then agrees with every later write", () => {
    const { store } = fresh();
    for (let i = 0; i < 30; i++) store.putThread(thread(`t${i}`, { channel: `c${i % 4}`, status: i % 3 === 0 ? "done" : "working" }));
    store.rebuildChannelStats();
    expectCountersMatch(store, "after rebuild");
    expect(store.threads.channelStats()).toHaveLength(4);
  });

  it("falls back to the table on a home whose counters were never built", () => {
    const { store } = fresh();
    // Simulate a pre-Round-88 home: rows exist, the derived table is empty.
    store.putThread(thread("t1", { channel: "a" }));
    store.rebuildChannelStats();
    (store as unknown as { db: { exec(sql: string): void } }).db.exec("DELETE FROM channel_stats");
    expect(store.threads.channelStats()).toEqual(store.threads.channelStatsFromTable());
    expectCountersMatch(store, "fallback");
  });
});

describe("#351: a home that predates the counters is backfilled once", () => {
  it("builds every channel from the table and keeps it exact under later writes", () => {
    const { store } = fresh();
    // Pre-table home: Threads exist, `channel_stats` was never built (and reads would fall back).
    for (let i = 0; i < 5; i++) store.putThread(thread(`old-a${i}`, { channel: "a", status: i < 3 ? "done" : "working" }));
    for (let i = 0; i < 3; i++) store.putThread(thread(`old-b${i}`, { channel: "b", status: i === 0 ? "failed" : "done" }));
    // Some counters can exist already, which used to suppress the fallback for every channel.
    (store as unknown as { db: { exec(sql: string): void } }).db.exec("DELETE FROM channel_stats WHERE channel = 'b'");

    store.prepareChannelStats();
    expectCountersMatch(store, "after the startup backfill");
    const rows = new Map(store.threads.channelStats().map((r) => [r.channel, r.threads]));
    expect(rows.get("a")).toBe(5);
    expect(rows.get("b")).toBe(3);

    // A new Thread in "a" must not disturb "b" (the reported symptom: b's history went to zero).
    store.putThread(thread("new-a", { channel: "a" }));
    expectCountersMatch(store, "after a new Thread in a");
    expect(new Map(store.threads.channelStats().map((r) => [r.channel, r.threads])).get("b")).toBe(3);

    // Idempotent: a second run changes nothing.
    const before = store.threads.channelStats();
    store.prepareChannelStats();
    expect(store.threads.channelStats()).toEqual(before);
  });
});

describe("channel outcomes (#190)", () => {
  it("counts terminal Threads by outcome for a health view", () => {
    const { store } = fresh();
    store.putThread(thread("a", { channel: "ops", status: "done" }));
    store.putThread(thread("b", { channel: "ops", status: "failed" }));
    store.putThread(thread("c", { channel: "ops", status: "working" }));
    expect(store.threads.channelOutcomes().get("ops")).toEqual({ done: 1, failed: 1, cancelled: 0, open: 1 });
  });
});
