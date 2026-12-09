import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Store } from "../packages/daemon/src/store.ts";
import { tempDir } from "./helpers.ts";
import { openStore } from "./harness/store.ts";

/**
 * Round 90 (#319 v7 A2/A3): the derived tables (`events_totals`, `origin_seq_max`) must equal a
 * full-table recomputation after every kind of write. The triggers in `store.ts` keep them exact;
 * this test is the oracle that catches a trigger that forgets a branch (insert / import rewrite /
 * delete) or the wrong byte semantics.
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
  // Round 97 (v13 D1): behind = the highest position held minus the gap-free prefix held (or the pull
  // cursor, if further). Positions are unique per origin, so the prefix is where `origin_seq` still
  // equals its rank. The old oracle (`MAX - cursor`) called a Host holding every row "behind".
  const lag = (db.prepare(`
    SELECT p.thread_id AS threadId, p.origin_host AS originHost, p.mx - MAX(p.prefix, COALESCE(c.applied, 0)) AS behind
    FROM (
      SELECT thread_id, origin_host, MAX(origin_seq) AS mx, MAX(CASE WHEN origin_seq = rn THEN origin_seq ELSE 0 END) AS prefix
      FROM (SELECT thread_id, origin_host, origin_seq, ROW_NUMBER() OVER (PARTITION BY thread_id, origin_host ORDER BY origin_seq) AS rn
            FROM events WHERE origin_host IS NOT NULL AND origin_seq IS NOT NULL)
      GROUP BY thread_id, origin_host
    ) p LEFT JOIN origin_seq_max c ON c.thread_id = p.thread_id AND c.origin_host = p.origin_host
    WHERE p.mx - MAX(p.prefix, COALESCE(c.applied, 0)) > 0`).all() as Array<{ threadId: string; originHost: string; behind: number }>);
  return { agg, quarantined, lag };
}

function expectParity(store: Store) {
  const m = store.eventsMetrics();
  const t = truth(store);
  expect({ events: m.events, bytes: m.bytes, threads: m.threads }).toEqual(t.agg);
  expect(m.quarantined).toBe(t.quarantined);
  expect(m.replicationLag).toEqual(t.lag);
}

describe("derived event totals stay exact (#319 v7 A2/A3)", () => {
  it("matches a full re-scan across append, import, cursor advance and delete", () => {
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

    store.replication.advance("t1", "h1", 2);
    expectParity(store);

    // Put a threads row first: deleteThreads removes both the imported events (via the DELETE
    // trigger) and the derived origin rows (explicitly, since a stale origin would look ahead).
    store.putThread({
      threadId: "t1", orderId: "o1", kind: "order", channel: "default",
      from: { id: "cli:1", address: "cli@h1", host: "h1" }, targets: [], status: "done" as never,
      summary: "q", summaryTurn: 1, createdAt: 1, file, turns: 1, replies: [], declines: [],
    });
    store.deleteThreads(store.threads.list(10));
    expectParity(store);
    expect(store.replication.originsOf("t1")).toEqual([]);
  });

  it("does not treat an empty home as 'never built'", () => {
    const store = scratch();
    // A fresh store has zero rows but must still answer "nothing lags" (not "table missing").
    expect(store.replication.lag()).toEqual([]);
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
