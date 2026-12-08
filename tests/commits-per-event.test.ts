import { describe, expect, it } from "vitest";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { barista, customer, identity, startDaemon, untilClosed, useCleanup } from "./helpers.ts";

/**
 * Round 93 (#319 events/journal core): count SQLite commits per recorded event. The p99 profile
 * showed BEGIN/COMMIT as the largest self-time item under load; this gate counts, it never times.
 */
const cleanup = useCleanup();

const WRITE = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i;

/** Count commits on one connection: explicit COMMITs plus write statements run outside a transaction. */
export function countCommits(db: DatabaseSync): { commits: () => number; eventCommits: () => number; bySql: Map<string, number> } {
  let commits = 0;
  let eventCommits = 0;
  const bySql = new Map<string, number>();
  const exec = db.exec.bind(db);
  db.exec = ((sql: string) => {
    if (/^\s*COMMIT\b/i.test(sql)) {
      commits++;
      if (/writeRecordedEvent|commitGroup/.test(new Error().stack ?? "")) eventCommits++;
    }
    return exec(sql);
  }) as DatabaseSync["exec"];
  const prepare = db.prepare.bind(db);
  const wrapped = new WeakSet<StatementSync>();
  db.prepare = ((sql: string) => {
    const st = prepare(sql);
    // Round 93: transaction control runs through the statement cache too.
    if (/^\s*COMMIT\b/i.test(sql) && !wrapped.has(st)) {
      wrapped.add(st);
      const run = st.run.bind(st);
      st.run = ((...args: unknown[]) => {
        commits++;
        if (/writeRecordedEvent|commitGroup/.test(new Error().stack ?? "")) eventCommits++;
        return run(...(args as []));
      }) as StatementSync["run"];
    }
    if (!wrapped.has(st) && WRITE.test(sql)) {
      wrapped.add(st);
      const run = st.run.bind(st);
      st.run = ((...args: unknown[]) => {
        if (!db.isTransaction) {
          commits++;
          const key = sql.replace(/\s+/g, " ").slice(0, 60);
          bySql.set(key, (bySql.get(key) ?? 0) + 1);
        }
        return run(...(args as []));
      }) as StatementSync["run"];
    }
    return st;
  }) as DatabaseSync["prepare"];
  return { commits: () => commits, eventCommits: () => eventCommits, bySql };
}

describe("SQLite commits per recorded event", () => {
  it("shares commits between concurrent Orders", async () => {
    const d = await startDaemon("cpe-many");
    cleanup.push(d.stop);
    const b = await barista(d.addr, identity("worker"));
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const w = await c.ask({ to: "worker", body: "warm" });
    await untilClosed(c, w.threadId, w.orderId);
    const counter = countCommits((d.daemon.store as unknown as { db: DatabaseSync }).db);
    const events0 = (d.daemon as unknown as { stats: { events: number } }).stats.events;
    const orders = await Promise.all(Array.from({ length: 12 }, (_, i) => c.ask({ to: "worker", body: `parallel ${i}` })));
    await Promise.all(orders.map((o) => untilClosed(c, o.threadId, o.orderId)));
    const events = (d.daemon as unknown as { stats: { events: number } }).stats.events - events0;
    if (process.env.CAFE_COMMITS_VERBOSE) console.log(`concurrent events=${events} commits=${counter.commits()}`);
    expect(counter.commits()).toBeLessThan(events);
  });

  it("one local Order round trip", async () => {
    const d = await startDaemon("cpe");
    cleanup.push(d.stop);
    const b = await barista(d.addr, identity("worker"));
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    // Warm up: the first Order creates per-agent rows that later Orders only update.
    const w = await c.ask({ to: "worker", body: "warm" });
    await untilClosed(c, w.threadId, w.orderId);

    const db = (d.daemon.store as unknown as { db: DatabaseSync }).db;
    const counter = countCommits(db);
    const events0 = (d.daemon as unknown as { stats: { events: number } }).stats.events;
    const o = await c.ask({ to: "worker", body: "count my commits" });
    await untilClosed(c, o.threadId, o.orderId);
    await new Promise((r) => setTimeout(r, 50));
    const events = (d.daemon as unknown as { stats: { events: number } }).stats.events - events0;
    const perEvent = counter.commits() / events;
    if (process.env.CAFE_COMMITS_VERBOSE) console.log(`events=${events} commits=${counter.commits()} perEvent=${perEvent.toFixed(2)}`, Object.fromEntries(counter.bySql));
    expect(events).toBeGreaterThan(0);
    // Round 93 (events/journal core §4, review I6): the recorded event's own writes are exactly one
    // transaction; the export watermark and the follow-up progress no longer commit on their own.
    // Measured after the change: 7 events, 7 event commits, plus 2 registry saves and 2 publish-phase
    // outcome rows (11 in all; 27 before).
    // Round 93 group commit: the events of one callback share a COMMIT, so event commits ≤ events.
    // Measured: 7 events, 5 commits in all (27 before the round).
    expect(counter.eventCommits()).toBeGreaterThan(0);
    expect(counter.eventCommits()).toBeLessThanOrEqual(events);
    for (const sql of counter.bySql.keys()) expect(sql).not.toMatch(/journal_export|followup_projection_progress|search_|INTO events\(/);
    // Round 93 second batch: + at most one batched search catch-up per burst (write-amplification spec).
    expect(counter.commits()).toBeLessThanOrEqual(events);
  });

  // Round 97 (#319 v13 §3.2): a heartbeat renews a lease. It used to open an empty BEGIN IMMEDIATE /
  // COMMIT and move the stored activity time (a whole-row UPDATE 150 ms later), every 30 s per copy.
  it("commits nothing for heartbeats of a working Order", async () => {
    const d = await startDaemon("cpe-heartbeat");
    cleanup.push(d.stop);
    let beat: (() => Promise<void>) | undefined;
    let finish: (() => Promise<void>) | undefined;
    const b = await barista(d.addr, identity("worker"), async (h) => {
      await h.ack();
      beat = () => h.heartbeat();
      finish = () => h.reply("done");
    });
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const o = await c.ask({ to: "worker", body: "a long job" });
    while (!beat) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 400)); // the ack's debounced row write lands first
    const counter = countCommits((d.daemon.store as unknown as { db: DatabaseSync }).db);
    for (let i = 0; i < 5; i++) await beat();
    await new Promise((r) => setTimeout(r, 400)); // past the 150 ms meta flush
    expect(counter.commits()).toBe(0);
    // The live view still moves.
    const live = (d.daemon as unknown as { threadView(m: unknown, c: string): { lastActivityAt?: number } }).threadView(d.daemon.thread(o.threadId)!.meta, "list");
    expect(live.lastActivityAt).toBeGreaterThan(d.daemon.thread(o.threadId)!.meta.contentActivityAt ?? 0);
    await finish!();
    await untilClosed(c, o.threadId, o.orderId);
  });
});
