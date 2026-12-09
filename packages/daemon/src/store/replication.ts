import type { ThreadEnvelope } from "@cafe/protocol";
import { envelopesOf, type SqliteDb } from "./core.ts";

/** v16 step 1 shim, removed in step 5: how many Threads' skipped positions are remembered. */
const ADVANCED_MAX = 10_000;

/**
 * Round 92 (#319 v9 C): replication positions — how far this Host has reached each origin's events
 * per Thread and which origins a Thread holds, for the protocol-4 pull (`replication.ts`). Reads
 * `events` by `origin_seq` but never triggers a journal import: a peer pull answers from what is
 * committed. Statements only.
 *
 * #319 v16 §3.7 (schema v6) dropped `origin_seq_max`, the table these positions were kept in. Until
 * stage 2's step 5 deletes the pull path, they are derived from `events` (the partial index
 * `events_thread_origin_seq`), and the positions a pull consumed past without a row (`advance`) are
 * remembered in memory for this run only.
 */
export class ReplicationPositions {
  private readonly db: SqliteDb;
  /** v16 step 1 shim, removed in step 5: `threadId → origin → seq` a pull consumed past (`advance`). */
  private readonly advanced = new Map<string, Map<string, number>>();

  constructor(db: SqliteDb) {
    this.db = db;
  }

  /**
   * How far this Host has reached in `originHost`'s events of a Thread: held without a gap, or
   * consumed and legitimately skipped (0 = nothing yet).
   * v16 step 1 shim, removed in step 5: from the remembered position (or 0), chase the run of rows
   * held right after it — what the schema-5 trigger kept in `origin_seq_max.applied`.
   */
  position(threadId: string, originHost: string): number {
    const from = this.advanced.get(threadId)?.get(originHost) ?? 0;
    const next = this.db.prepare(`SELECT 1 FROM events WHERE thread_id = ? AND origin_host = ? AND origin_seq = ?
      AND origin_host IS NOT NULL AND origin_seq IS NOT NULL`).get(threadId, originHost, from + 1);
    if (!next) return from;
    const end = this.db.prepare(`SELECT MIN(e.origin_seq) AS n FROM events e
      WHERE e.thread_id = ? AND e.origin_host = ? AND e.origin_seq > ? AND e.origin_host IS NOT NULL AND e.origin_seq IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM events n WHERE n.thread_id = e.thread_id AND n.origin_host = e.origin_host AND n.origin_seq = e.origin_seq + 1
          AND n.origin_host IS NOT NULL AND n.origin_seq IS NOT NULL)`).get(threadId, originHost, from) as { n: number | null };
    const reached = end.n ?? from;
    // Held rows stay held until the Thread is deleted (`forget`): remember the run's end, so the next
    // call probes one row past it instead of walking the whole run again.
    if (reached > from) this.advance(threadId, originHost, reached);
    return reached;
  }

  /**
   * Per origin, the position reached in a Thread: rows held, or positions consumed and skipped.
   * v16 step 1 shim, removed in step 5: the highest row held, or the remembered position.
   */
  reachedOf(threadId: string): Array<{ originHost: string; seq: number }> {
    const reached = new Map(this.originsOf(threadId).map((o) => [o.originHost, o.maxSeq]));
    for (const [originHost, seq] of this.advanced.get(threadId) ?? []) reached.set(originHost, Math.max(reached.get(originHost) ?? 0, seq));
    return [...reached].map(([originHost, seq]) => ({ originHost, seq }));
  }

  /**
   * A pull consumed every position up to `seq` (applied or legitimately skipped).
   * v16 step 1 shim, removed in step 5: remembered in memory for this run (schema v6 has no table for
   * it); a restart pulls the skipped positions once more and consumes them again.
   */
  advance(threadId: string, originHost: string, seq: number): void {
    let origins = this.advanced.get(threadId);
    if ((origins?.get(originHost) ?? 0) >= seq) return;
    if (!origins) {
      if (this.advanced.size >= ADVANCED_MAX) this.advanced.delete(this.advanced.keys().next().value!);
      this.advanced.set(threadId, (origins = new Map()));
    }
    origins.set(originHost, seq);
  }

  /** v16 step 1 shim, removed in step 5: deleted Threads start from nothing (`deleteThreads`, after COMMIT). */
  forget(threadIds: readonly string[]): void {
    for (const threadId of threadIds) this.advanced.delete(threadId);
  }

  /**
   * Events of one Thread from one origin after `seq`, oldest first, bounded by `limit`.
   *
   * This is what a peer pulls after a disconnect. Ordering is by `origin_seq` (the origin's own
   * sequence), not by arrival time, so a receiver reconstructs the sender's order exactly.
   */
  eventsSince(threadId: string, originHost: string, seq: number, limit: number): ThreadEnvelope[] {
    const rows = this.db.prepare("SELECT json FROM events WHERE thread_id = ? AND origin_host = ? AND origin_seq > ? ORDER BY origin_seq LIMIT ?")
      .all(threadId, originHost, seq, limit) as { json: string }[];
    return envelopesOf(rows);
  }

  /**
   * Thread ids most likely to need replication: every open Thread plus the most recently active
   * closed ones. Bounded on purpose — "every Thread ever" is unbounded work for a position summary.
   */
  recentThreads(limit: number): string[] {
    // Round 96 (#319 v12 A3, review I4): one statement per partial index — open Threads (sorted;
    // the small set), then the most recently active closed ones — so "open first" does not depend on
    // how a compound SELECT happens to emit its rows.
    const open = (this.db.prepare("SELECT thread_id FROM threads WHERE terminal = 0 ORDER BY last_activity DESC, thread_id LIMIT ?")
      .all(limit) as Array<{ thread_id: string }>).map((row) => row.thread_id);
    if (open.length >= limit) return open;
    const closed = (this.db.prepare("SELECT thread_id FROM threads WHERE terminal = 1 ORDER BY last_activity DESC, thread_id LIMIT ?")
      .all(limit - open.length) as Array<{ thread_id: string }>).map((row) => row.thread_id);
    return [...open, ...closed];
  }

  /**
   * Every origin this Thread holds events from, so a replica knows what to pull.
   * v16 step 1 shim, removed in step 5: grouped over the Thread's rows in the partial index (schema v6
   * dropped the derived table).
   */
  originsOf(threadId: string): Array<{ originHost: string; maxSeq: number }> {
    return (this.db.prepare(`SELECT origin_host AS originHost, MAX(origin_seq) AS maxSeq FROM events
      WHERE thread_id = ? AND origin_host IS NOT NULL AND origin_seq IS NOT NULL GROUP BY origin_host ORDER BY origin_host`).all(threadId) as Array<{ originHost: string; maxSeq: number }>);
  }

  /** Round 97: whether this Host already holds an event (a primary-key lookup). */
  holds(eventId: string): boolean {
    return this.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(eventId) !== undefined;
  }

  /**
   * Round 97 (v13 D1): per origin, the position this Host holds without a gap.
   * v16 step 1 shim, removed in step 5: `position` for every origin held or remembered.
   */
  appliedOf(threadId: string): Map<string, number> {
    const origins = new Set([...this.originsOf(threadId).map((o) => o.originHost), ...(this.advanced.get(threadId)?.keys() ?? [])]);
    return new Map([...origins].map((originHost) => [originHost, this.position(threadId, originHost)]));
  }

  /**
   * Round 91 (#319 v8 A5): `originsOf` for many Threads in one statement.
   *
   * `askAhead` called the single-Thread form once per candidate — 500 indexed queries (5.9 ms
   * measured) every 2 s. One `IN (...)` answers the same question in 0.53 ms because the per-query
   * overhead dominates at this size. The result is grouped in JS so callers keep the same shape.
   */
  originsOfMany(threadIds: readonly string[]): Map<string, Array<{ originHost: string; maxSeq: number }>> {
    const out = new Map<string, Array<{ originHost: string; maxSeq: number }>>();
    if (!threadIds.length) return out;
    const unique = [...new Set(threadIds)];
    // SQLite's default limit is 32,766 bound parameters; a batch this large is still far below it.
    // v16 step 1 shim, removed in step 5: grouped over the partial index, as `originsOf`.
    const rows = this.db.prepare(
      `SELECT thread_id, origin_host AS originHost, MAX(origin_seq) AS maxSeq FROM events
        WHERE thread_id IN (${unique.map(() => "?").join(", ")}) AND origin_host IS NOT NULL AND origin_seq IS NOT NULL
        GROUP BY thread_id, origin_host ORDER BY thread_id, origin_host`,
    ).all(...unique) as Array<{ thread_id: string; originHost: string; maxSeq: number }>;
    for (const row of rows) {
      const list = out.get(row.thread_id) ?? [];
      list.push({ originHost: row.originHost, maxSeq: row.maxSeq });
      out.set(row.thread_id, list);
    }
    return out;
  }

  /**
   * The replication lag per origin: positions this Host knows exist (it holds a later one) but has
   * not applied without a gap.
   * v16 step 1 shim, removed in step 5: always empty. It read `origin_seq_max`, which schema v6
   * dropped; over `events` it would group the whole table every 2 s. Lost pushes are still found by
   * the position exchange (`askAhead`); a gap only this Host's own rows reveal waits for stage 2's
   * paging, which replaces this (§4.9: per-link lag).
   */
  lag(): Array<{ threadId: string; originHost: string; behind: number }> {
    return [];
  }
}
