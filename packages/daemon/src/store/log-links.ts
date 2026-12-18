import type { SqliteDb } from "./core.ts";

/** #319 v16 §4.1: which way a Host link's log flows into this Host. */
export type LinkMode = "fromRoot" | "fromChildTls" | "fromChildPlain";

/** #319 v16 §3.7, §4.4: how far this Host has read one peer's log over one mode (`log_received`). */
export interface LogReceivedRow {
  peer: string;
  logId: string;
  mode: LinkMode;
  /** The sender's epoch at `pos`; null while the sender had none yet (rev.7 I1). */
  epochN: number | null;
  epochRun: string | null;
  pos: number;
  /** Where a paged `log/prior` stopped (§4.5). */
  priorCursor: string | null;
  /** This round of paging asks for this Host's own origin too (`includeOwnOrigin`, §4.4). */
  ownOrigin: boolean;
}

/**
 * #319 v16 §3.7: the receiving side's log positions, one row per `(peer, mode)` — the current
 * `log_id`'s (rev.7 M8, §4.7). Statements only; the caller owns the transaction.
 */
export class LogReceived {
  private readonly db: SqliteDb;

  constructor(db: SqliteDb) {
    this.db = db;
  }

  /** Every record, offline peers included (§4.9 reports each). */
  all(): LogReceivedRow[] {
    const rows = this.db.prepare(`SELECT peer, log_id AS logId, mode, epoch_n AS epochN, epoch_run AS epochRun, pos,
      prior_cursor AS priorCursor, own_origin AS ownOrigin FROM log_received ORDER BY peer, mode, log_id`).all() as Array<Omit<LogReceivedRow, "ownOrigin"> & { ownOrigin: number }>;
    return rows.map((r) => ({ ...r, ownOrigin: r.ownOrigin === 1 }));
  }

  /** #376 §3.5: drop every position read over `mode`; the next link reads that log from its start. */
  forgetMode(mode: LinkMode): number {
    return Number(this.db.prepare("DELETE FROM log_received WHERE mode = ?").run(mode).changes);
  }

  /** Write one record; a row of another `log_id` for the same `(peer, mode)` goes. */
  put(row: LogReceivedRow): void {
    this.db.prepare("DELETE FROM log_received WHERE peer = ? AND mode = ? AND log_id <> ?").run(row.peer, row.mode, row.logId);
    this.db.prepare(`INSERT INTO log_received(peer, log_id, mode, epoch_n, epoch_run, pos, prior_cursor, own_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(peer, log_id, mode) DO UPDATE SET epoch_n = excluded.epoch_n, epoch_run = excluded.epoch_run, pos = excluded.pos,
        prior_cursor = excluded.prior_cursor, own_origin = excluded.own_origin`)
      .run(row.peer, row.logId, row.mode, row.epochN, row.epochRun, row.pos, row.priorCursor, row.ownOrigin ? 1 : 0);
  }
}

/** #319 v16 §4.5 (rev.9 CRIT-B): an orphan repair of a Thread that started over a link and has not finished. */
export interface ThreadRepair {
  threadId: string;
  peer: string;
  mode: LinkMode;
  startedAt: number;
}

/**
 * #319 v16 §3.7, §4.5: the repair marks (`thread_repairs`). A row exists only while a repair is under
 * way or was interrupted; the daemon keeps the set in memory (read at `armLog()`). Statements only;
 * the caller owns the transaction (a mark rides the unit of the `log/prior` block it belongs to).
 */
export class ThreadRepairs {
  private readonly db: SqliteDb;

  constructor(db: SqliteDb) {
    this.db = db;
  }

  all(): ThreadRepair[] {
    return this.db.prepare("SELECT thread_id AS threadId, peer, mode, started_at AS startedAt FROM thread_repairs ORDER BY thread_id, peer, mode").all() as unknown as ThreadRepair[];
  }

  count(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM thread_repairs").get() as { n: number }).n;
  }

  /** Mark a repair started; an existing mark keeps its start. Whether a row was added. */
  add(threadId: string, peer: string, mode: LinkMode, startedAt: number): boolean {
    return Number(this.db.prepare("INSERT OR IGNORE INTO thread_repairs(thread_id, peer, mode, started_at) VALUES (?, ?, ?, ?)").run(threadId, peer, mode, startedAt).changes) > 0;
  }

  /** Drop one link's mark. Whether there was one. */
  remove(threadId: string, peer: string, mode: LinkMode): boolean {
    return Number(this.db.prepare("DELETE FROM thread_repairs WHERE thread_id = ? AND peer = ? AND mode = ?").run(threadId, peer, mode).changes) > 0;
  }

  /** Drop every mark of a Thread (its deletion). How many went. */
  removeThread(threadId: string): number {
    return Number(this.db.prepare("DELETE FROM thread_repairs WHERE thread_id = ?").run(threadId).changes);
  }

  /** Drop the marks started before `before` (the staging horizon, §4.5 m-b); the rows that went, to count. */
  expire(before: number): ThreadRepair[] {
    return this.db.prepare("DELETE FROM thread_repairs WHERE started_at < ? RETURNING thread_id AS threadId, peer, mode, started_at AS startedAt").all(before) as unknown as ThreadRepair[];
  }
}
