import type { ThreadEnvelope } from "@cafe/protocol";
import { envelopesOf, type SqliteDb } from "./core.ts";

/**
 * Round 92 (#319 v9 C): replication positions — how far this Host has applied each origin's events
 * per Thread (`replication_cursor`), which origins a Thread holds (`origin_seq_max`, kept by
 * triggers), and the resulting lag. Reads `events` by `origin_seq` but never triggers a journal
 * import: a peer pull answers from what is committed. Statements only.
 */
export class ReplicationPositions {
  private readonly db: SqliteDb;

  constructor(db: SqliteDb) {
    this.db = db;
  }

  /** How far this Host has applied events from `originHost` in a Thread (0 = nothing yet). */
  cursor(threadId: string, originHost: string): number {
    const row = this.db.prepare("SELECT seq FROM replication_cursor WHERE thread_id = ? AND origin_host = ?").get(threadId, originHost) as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  /** Every origin this Host has a replication position for in a Thread (pulled, not only held). */
  cursors(threadId: string): Array<{ originHost: string; seq: number }> {
    return this.db.prepare("SELECT origin_host AS originHost, seq FROM replication_cursor WHERE thread_id = ?").all(threadId) as Array<{ originHost: string; seq: number }>;
  }

  /** Advance a replication cursor. Never moves backwards: a replay applies older rows idempotently. */
  advance(threadId: string, originHost: string, seq: number): void {
    this.db.prepare("INSERT INTO replication_cursor(thread_id, origin_host, seq, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id, origin_host) DO UPDATE SET seq = MAX(replication_cursor.seq, excluded.seq), updated_at = excluded.updated_at")
      .run(threadId, originHost, seq, Date.now());
    // Round 97 (v13 D1): a pull consumed every position up to `seq` (applied or legitimately skipped).
    this.db.prepare("UPDATE origin_seq_max SET applied = MAX(applied, ?) WHERE thread_id = ? AND origin_host = ?").run(seq, threadId, originHost);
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

  /** Every origin this Thread holds events from, so a replica knows what to pull. Derived table so a
   * 500-Thread `askAhead` does not GROUP BY over each Thread's whole history. */
  originsOf(threadId: string): Array<{ originHost: string; maxSeq: number }> {
    return (this.db.prepare("SELECT origin_host AS originHost, max_seq AS maxSeq FROM origin_seq_max WHERE thread_id = ? ORDER BY origin_host").all(threadId) as Array<{ originHost: string; maxSeq: number }>);
  }

  /** Round 97: whether this Host already holds an event (a primary-key lookup). */
  holds(eventId: string): boolean {
    return this.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(eventId) !== undefined;
  }

  /** Round 97 (v13 D1): per origin, the position this Host holds without a gap (`origin_seq_max.applied`). */
  appliedOf(threadId: string): Map<string, number> {
    const rows = this.db.prepare("SELECT origin_host AS originHost, applied FROM origin_seq_max WHERE thread_id = ?").all(threadId) as Array<{ originHost: string; applied: number }>;
    return new Map(rows.map((r) => [r.originHost, r.applied]));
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
    const rows = this.db.prepare(
      `SELECT thread_id, origin_host AS originHost, max_seq AS maxSeq FROM origin_seq_max
        WHERE thread_id IN (${unique.map(() => "?").join(", ")}) ORDER BY thread_id, origin_host`,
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
   * not applied without a gap. Reads `origin_seq_max` (kept by triggers) instead of grouping over
   * `events`, so the 2 s retry loop is cheap at any history size. Round 97 (v13 D1): measured against
   * `applied` (pushed and local rows advance it), not only the pull cursor, so a caught-up Host is idle.
   */
  lag(): Array<{ threadId: string; originHost: string; behind: number }> {
    return (this.db.prepare(`
      SELECT o.thread_id AS threadId, o.origin_host AS originHost,
             o.max_seq - MAX(o.applied, COALESCE(c.seq, 0)) AS behind
      FROM origin_seq_max o
      LEFT JOIN replication_cursor c ON c.thread_id = o.thread_id AND c.origin_host = o.origin_host
      WHERE o.max_seq > o.applied AND o.max_seq - MAX(o.applied, COALESCE(c.seq, 0)) > 0`)
      .all() as Array<{ threadId: string; originHost: string; behind: number }>);
  }
}
