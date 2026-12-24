import type { SqliteDb } from "./core.ts";

/**
 * #319 v16 §4.4 (rev.8 I-1): a row's origin as it was written (`origin = originHost ?? eventHostId ??
 * host`); rows from before Round 86 have no `origin_host` and must still be shipped.
 */
const ORIGIN = "COALESCE(origin_host, event_host_id, host)";

// The WHERE clause of the existing events_thread_history partial index.
export const THREAD_HISTORY_PREDICATE = `type IN ('order.created', 'order.replaced', 'order.final-accepted') OR final_answer = 1
  OR (type = 'order.overridden' AND final = 1)`;

/**
 * The newest rows of a Thread's prompt history. Round 193: a replaced Order is left out here and not by
 * the caller, so edits do not use up the limit. The second parameter is an Order whose replacement is
 * being made and is not recorded yet.
 */
export const HISTORY_ROWS_SQL = `SELECT seq, json FROM events WHERE thread_id = ?
  AND (${THREAD_HISTORY_PREDICATE})
  AND NOT (type IN ('order.created', 'order.replaced')
    AND (order_id IS ? OR EXISTS (SELECT 1 FROM events AS later WHERE later.previous_order_id = events.order_id AND later.thread_id = events.thread_id))
    AND NOT EXISTS (SELECT 1 FROM events AS said WHERE said.thread_id = events.thread_id AND said.order_id = events.order_id AND said.final_answer = 1)
    AND NOT EXISTS (SELECT 1 FROM events AS said WHERE said.order_id = events.order_id AND said.type IN ('order.final-accepted', 'order.overridden')
      AND (said.type = 'order.final-accepted' OR said.final = 1)))
  ORDER BY seq DESC LIMIT ?`;

export interface HistoryKey { threadId: string; seq: number }
export interface HistoryCandidate extends HistoryKey { orderId: string; legacyCreation: boolean }

/** §4.6 (rev.8 M-3): `IN (…)` lists come in these lengths only, so the statement cache gains four texts. */
const IN_CHUNKS = [500, 64, 8, 1] as const;

/** One scanned row of the sender's log (`fromRoot` reads no JSON; §4.4 rev.9 IMP-1). */
export interface ScannedRow {
  rowid: number;
  threadId: string;
  origin: string;
  originSeq: number | null;
  /** The row's time: a join's `joinAt` when `since` is this row (§3.5 rev.7 I3). */
  at: number;
}

/** One row of a Thread's history (`prior`, `log/prior`). */
export interface ThreadRow {
  rowid: number;
  seq: number;
  origin: string;
  originSeq: number | null;
  json: string;
}

/** One scanned row of a child's log: the JSON only when the row is relevant (`CASE … THEN json END`). */
export interface ScannedChildRow {
  rowid: number;
  origin: string;
  originSeq: number | null;
  json: string | null;
}

/**
 * Split `items` into the fixed `IN` lengths (500, then 64, 8, 1 for the rest), in order.
 * Exported for the tests that count the statement texts.
 */
export function inChunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  let at = 0;
  for (const size of IN_CHUNKS) {
    while (items.length - at >= size) {
      out.push(items.slice(at, at + size));
      at += size;
    }
  }
  return out;
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(", ");
}

/**
 * #319 v16 §4.4–§4.6: the statements of log shipping over `events` — the sender's page scan (one
 * statement, iterated), the per-Thread `since` probe, the JSON of relevant rows, and the receiver's
 * batched `holds`. Reads only; never in a transaction of their own (the handlers run between them).
 *
 * The scans return the statement's iterator: the caller reads it to the end or stops it (`return()`)
 * in the same synchronous step, so the cached statement is never used twice at once
 * (`store/core.ts`).
 */
export class LogScan {
  private readonly db: SqliteDb;

  constructor(db: SqliteDb) {
    this.db = db;
  }

  /** Snapshot the index bound. Only repair's own new routes are guaranteed outside this index. */
  historyEnd(): HistoryKey | undefined {
    return this.db.prepare(`SELECT thread_id AS threadId, seq FROM events INDEXED BY events_thread_history
      WHERE ${THREAD_HISTORY_PREDICATE} ORDER BY thread_id DESC, seq DESC LIMIT 1`).get() as HistoryKey | undefined;
  }

  /** Filter only after taking the bounded index page, so sparse legacy rows cannot cause a long scan. */
  historyCandidates(after: HistoryKey, end: HistoryKey, limit: number): HistoryCandidate[] {
    return this.db.prepare(`SELECT thread_id AS threadId, seq, order_id AS orderId,
      type = 'order.created' AND event_host_id IS NULL AS legacyCreation
      FROM events INDEXED BY events_thread_history WHERE (${THREAD_HISTORY_PREDICATE})
      AND (thread_id, seq) > (?, ?) AND (thread_id, seq) <= (?, ?)
      ORDER BY thread_id, seq LIMIT ?`).all(after.threadId, after.seq, end.threadId, end.seq, limit) as unknown as HistoryCandidate[];
  }

  /** Exact Order facts needed by closed-history repair. A fifth row is already ambiguous. */
  closedOrderRows(threadId: string, orderId: string): Array<{ json: string; originHost: string }> {
    return this.db.prepare(`SELECT json, ${ORIGIN} AS originHost FROM events INDEXED BY events_order_type_seq
      WHERE order_id = ? AND thread_id = ? AND type IN ('order.created', 'order.replaced', 'order.routed', 'order.cancelled', 'order.closed')
      LIMIT 5`).all(orderId, threadId) as Array<{ json: string; originHost: string }>;
  }

  hasReplacement(threadId: string, orderId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM events INDEXED BY events_previous
      WHERE previous_order_id = ? AND thread_id = ? AND type = 'order.replaced' LIMIT 1`).get(orderId, threadId) !== undefined;
  }

  /** `fromRoot`: the metadata of every row after `after`, in rowid order (no JSON, rev.9 IMP-1). */
  scanMeta(after: number): IterableIterator<ScannedRow> {
    return this.db.prepare(`SELECT rowid, thread_id AS threadId, ${ORIGIN} AS origin, origin_seq AS originSeq, at FROM events WHERE rowid > ? ORDER BY rowid`)
      .iterate(after) as unknown as IterableIterator<ScannedRow>;
  }

  /**
   * §4.5 (rev.9 m6): a Thread's rows before rowid `before`, in this Host's `seq` order, after `afterSeq`
   * — a join's history (`prior`, not the joining Host's own origin: `exclude`) or an orphan repair's
   * (`log/prior`, every origin: no `exclude`). Iterated: the caller stops at its byte budget.
   */
  threadRows(threadId: string, before: number, afterSeq: number, exclude?: readonly [string, string]): IterableIterator<ThreadRow> {
    if (exclude) {
      return this.db.prepare(`SELECT rowid, seq, ${ORIGIN} AS origin, origin_seq AS originSeq, json FROM events
        WHERE thread_id = ? AND rowid < ? AND seq > ? AND ${ORIGIN} NOT IN (?, ?) ORDER BY seq`)
        .iterate(threadId, before, afterSeq, exclude[0], exclude[1]) as unknown as IterableIterator<ThreadRow>;
    }
    return this.db.prepare(`SELECT rowid, seq, ${ORIGIN} AS origin, origin_seq AS originSeq, json FROM events
      WHERE thread_id = ? AND rowid < ? AND seq > ? ORDER BY seq`)
      .iterate(threadId, before, afterSeq) as unknown as IterableIterator<ThreadRow>;
  }

  /** `fromChildTls`: every row after `after`; the JSON of the rows whose origin is `self` (§4.2 rev.7 M1). */
  scanOwnOrigin(after: number, self: string): IterableIterator<ScannedChildRow> {
    return this.db.prepare(`SELECT rowid, ${ORIGIN} AS origin, origin_seq AS originSeq, CASE WHEN ${ORIGIN} = ? THEN json END AS json FROM events WHERE rowid > ? ORDER BY rowid`)
      .iterate(self, after) as unknown as IterableIterator<ScannedChildRow>;
  }

  /**
   * `fromChildPlain`: every row after `after`; the JSON of the rows whose origin is not the Root (its
   * two keys), or of every row when the Root asked for its own origin too (`includeOwnOrigin`).
   */
  scanOtherOrigin(after: number, root: readonly [string, string], includeRoot: boolean): IterableIterator<ScannedChildRow> {
    if (includeRoot) {
      return this.db.prepare(`SELECT rowid, ${ORIGIN} AS origin, origin_seq AS originSeq, json FROM events WHERE rowid > ? ORDER BY rowid`)
        .iterate(after) as unknown as IterableIterator<ScannedChildRow>;
    }
    return this.db.prepare(`SELECT rowid, ${ORIGIN} AS origin, origin_seq AS originSeq, CASE WHEN ${ORIGIN} NOT IN (?, ?) THEN json END AS json FROM events WHERE rowid > ? ORDER BY rowid`)
      .iterate(root[0], root[1], after) as unknown as IterableIterator<ScannedChildRow>;
  }

  /** §4.4 (rev.8 I-5): the rowid from which a Thread is relevant to a Host (either key), or null. */
  sinceOf(threadId: string, keys: readonly [string, string]): number | null {
    return (this.db.prepare("SELECT MIN(since) AS since FROM thread_hosts WHERE thread_id = ? AND host IN (?, ?)").get(threadId, keys[0], keys[1]) as { since: number | null }).since;
  }

  /** The JSON of these rows, by rowid (fixed-length `IN` lists; rows deleted since are absent). */
  jsonOf(rowids: readonly number[]): Map<number, string> {
    const out = new Map<number, string>();
    for (const chunk of inChunks(rowids)) {
      for (const row of this.db.prepare(`SELECT rowid, json FROM events WHERE rowid IN (${placeholders(chunk.length)})`).all(...chunk) as Array<{ rowid: number; json: string }>) {
        out.set(row.rowid, row.json);
      }
    }
    return out;
  }

  /**
   * §3.4 (rev.2 I6, N22): whether this Host holds an event — one primary-key read; a received event it
   * holds is consumed by it (the entry check of `writeRecordedEvent`).
   */
  holds(eventId: string): boolean {
    return this.db.prepare("SELECT 1 FROM events WHERE event_id = ?").get(eventId) !== undefined;
  }

  /** §4.6 (rev.7 I6, rev.8 M-3): which of these events this Host holds, in fixed-length `IN` lists. */
  held(eventIds: readonly string[]): Set<string> {
    const out = new Set<string>();
    for (const chunk of inChunks(eventIds)) {
      for (const row of this.db.prepare(`SELECT event_id AS id FROM events WHERE event_id IN (${placeholders(chunk.length)})`).all(...chunk) as Array<{ id: string }>) {
        out.add(row.id);
      }
    }
    return out;
  }
}
