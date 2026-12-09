import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { tempDir } from "./helpers.ts";
import { openStore, originsOf } from "./harness/store.ts";

/**
 * Round 90 (#319 v7 A2/A3), rewritten for schema v8 (#319 v17 §3.C): `eventsMetrics` is computed from
 * `events` on demand now that the derived table and its per-event triggers are gone. This test keeps
 * the old oracle — a direct full-table recomputation — so the on-demand aggregation cannot drift from
 * the byte semantics (LENGTH counts code points, not UTF-8 bytes) or miss a write path.
 */
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function scratch() {
  const home = tempDir(cleanups, "cafe-totals-");
  const store = openStore(home);
  cleanups.push(() => store.close());
  return store;
}

const created = (threadId: string, orderId: string, body = "问题"): ThreadEnvelope => ({
  eventId: `${orderId}-created`, threadId, orderId, host: "h1", eventHostId: "h1", at: 1,
  event: {
    type: "order.created",
    order: { orderId, threadId, kind: "order", from: { id: "cli:1", address: "cli@h1", host: "h1" }, body, createdAt: 1, chain: [], depth: 0, history: [], turn: 1 },
  },
});
const replied = (threadId: string, orderId: string, i: number, text = `答案 ${i}`): ThreadEnvelope => ({
  eventId: `${orderId}-r${i}`, threadId, orderId, host: "h1", eventHostId: "h1", at: i + 1,
  event: { type: "order.replied", agentId: "a", text, final: false },
});

/** Recompute from `events` directly, exactly as the old code did. */
function truth(store: Store) {
  const db = (store as unknown as { db: { prepare: (sql: string) => { get: () => unknown; all: () => unknown[] } } }).db;
  const agg = db.prepare("SELECT COUNT(*) AS events, COALESCE(SUM(LENGTH(json)),0) AS bytes, COUNT(DISTINCT thread_id) AS threads FROM events").get() as { events: number; bytes: number; threads: number };
  const quarantined = (db.prepare("SELECT COUNT(*) AS n FROM (SELECT thread_id FROM events GROUP BY thread_id HAVING SUM(CASE WHEN type IN ('order.created','order.replaced') THEN 1 ELSE 0 END) = 0)").get() as { n: number }).n;
  return { agg, quarantined };
}

function expectParity(store: Store) {
  const m = store.eventsMetrics();
  const t = truth(store);
  expect({ events: m.events, bytes: m.bytes, threads: m.threads }).toEqual(t.agg);
  expect(m.quarantined).toBe(t.quarantined);
  expect(m).not.toHaveProperty("replicationLag");
}

describe("event totals answer from events directly (#319 v17 §3.C)", () => {
  it("matches a full re-scan across append, import and delete", () => {
    const store = scratch();
    const file = store.threadFile("t1", 1_700_000_000_000);
    store.appendEvent(file, created("t1", "o1"));
    // CJK bodies: LENGTH() counts code points, not bytes; the derived value must follow it.
    for (let i = 1; i <= 3; i++) store.appendEvent(file, replied("t1", "o1", i, `中文答案🧪 ${i}`));
    expectParity(store);

    // Round 95: an import only adds events the authority does not hold (never rewrites one).
    writeFileSync(file, `${JSON.stringify(replied("t1", "o1", 9, "导入的一段回答"))}\n`);
    store.importJournal(file);
    expectParity(store);

    // Put a threads row first: deleteThreads removes the events, and the DELETE trigger their totals.
    store.putThread({
      threadId: "t1", orderId: "o1", kind: "order", channel: "default",
      from: { id: "cli:1", address: "cli@h1", host: "h1" }, targets: [], status: "done" as never,
      summary: "q", summaryTurn: 1, createdAt: 1, file, turns: 1, replies: [], declines: [],
    });
    store.deleteThreads(store.threads.list(10));
    expectParity(store);
    expect(originsOf(store, "t1")).toEqual([]);
  });

  it("does not treat an empty home as 'never built'", () => {
    const store = scratch();
    expect(store.eventsMetrics()).toMatchObject({ events: 0, bytes: 0, threads: 0, quarantined: 0 });
  });

  it("counts a Thread with no creation line as quarantined, and clears it once one arrives", () => {
    const store = scratch();
    const file = store.threadFile("t2", 1_700_000_000_000);
    store.appendEvent(file, replied("t2", "o2", 1)); // reply before its creation
    expect(store.eventsMetrics().quarantined).toBe(1);
    store.appendEvent(file, created("t2", "o2"));
    expect(store.eventsMetrics().quarantined).toBe(0);
    expectParity(store);
  });
});
