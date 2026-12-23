import type { ThreadEnvelope } from "@cafe/protocol";
import { Store, type StoreOptions } from "../../packages/daemon/src/store.ts";

/**
 * #319 v16 §3.1 (rev.3 MINOR 4): a Store opened the way the daemon opens its own — the leased schema
 * update, the event log armed and this run's epoch open — for tests that insert events directly
 * (`appendEvent`). A test Store holds no writer lease, so it must not share a home
 * with a running daemon; one that only reads next to a daemon uses `new Store(home)`.
 */
export function openStore(home: string, opts: StoreOptions = {}): Store {
  const store = new Store(home, { migrate: true, ...opts });
  store.armLog();
  store.ensureLogOpen();
  return store;
}

/** A Thread's whole history, appended in order. */
export function appendEvents(store: Store, file: string, events: readonly ThreadEnvelope[]): void {
  store.transaction(() => { for (const event of events) store.appendEvent(file, event); });
}

type Rows = { db: { prepare(sql: string): { all(...args: unknown[]): unknown[] } } };

/**
 * #319 v16 stage 2: the origin positions a Store holds for a Thread — per origin, the highest
 * `origin_seq` among its rows (what protocol 4's `replication.originsOf` read). Test-only: the log
 * ships by rowid, and nothing in the daemon reads per-origin positions any more.
 */
export function originsOf(store: Store, threadId: string): Array<{ originHost: string; maxSeq: number }> {
  return (store as unknown as Rows).db.prepare(`SELECT origin_host AS originHost, MAX(origin_seq) AS maxSeq FROM events
    WHERE thread_id = ? AND origin_host IS NOT NULL AND origin_seq IS NOT NULL GROUP BY origin_host ORDER BY origin_host`).all(threadId) as Array<{ originHost: string; maxSeq: number }>;
}

/** Test-only: a Thread's events from one origin after `seq`, by `origin_seq` (what protocol 4 paged). */
export function eventsSince(store: Store, threadId: string, originHost: string, seq: number, limit: number): ThreadEnvelope[] {
  return ((store as unknown as Rows).db.prepare("SELECT json FROM events WHERE thread_id = ? AND origin_host = ? AND origin_seq > ? ORDER BY origin_seq LIMIT ?")
    .all(threadId, originHost, seq, limit) as Array<{ json: string }>).map((row) => JSON.parse(row.json) as ThreadEnvelope);
}
