import { threadParticipants, type ThreadMeta } from "@cafe/protocol";
import { threadMeta, type SqliteDb } from "./core.ts";

/**
 * #414: a children cursor this Home cannot place. Reading on would restart at the first page and
 * repeat it; callers check the cursor first (see `Daemon.childView`), so this is a backstop.
 */
function unknownChildCursor(parentThreadId: string, threadId: string): never {
  throw new Error(`unknown children cursor ${threadId} for Thread ${parentThreadId}`);
}

type DependencyRow = { rowKey: string; at: number; id: string };

/**
 * Round 92 (#319 v9 C): Thread metadata rows and what is derived from them in the write path —
 * the per-channel counters (`channel_stats`), the participant index (`thread_participants`) and
 * the follow-up projection cursor (`followup_projection_progress`). Split out of `Store`.
 *
 * Statements only. Multi-statement writes run inside a transaction the composition root opens
 * (`Store.putThread`, `rebuildChannelStats`, `deleteThreads`).
 */

/** A keyset position in a newest-first Thread list. */
export type ThreadCursor = { createdAt: number; threadId: string };

/**
 * #397: an Order's owner credential digest (JSON text, as `setKv` stores it): the key that may
 * cancel it, else the human owner key. One definition for `cafe cancel`/`stop` (through
 * `Store.orderOwnerDigest`) and the inbox walk; `orderId` is an SQL expression.
 */
export function orderOwnerSql(orderId: string): string {
  return `COALESCE((SELECT value FROM kv WHERE key = 'cancel-owner:' || ${orderId}), (SELECT value FROM kv WHERE key = 'human-owner:' || ${orderId}))`;
}

export class ThreadRows {
  private readonly db: SqliteDb;

  constructor(db: SqliteDb) {
    this.db = db;
  }

  private humanIndexed = false;

  /**
   * #397: the `human` column (`from.id` is a person's surface, `cli:…`) and its partial index, added
   * on first use and idempotently, like the `STATE_MAPS` tables: an index only reads need is not a
   * ladder step, which would raise the writer floor and refuse a rollback. The column is VIRTUAL
   * (no storage) and computed from `meta`, which only `putThread` writes, so it cannot drift; an
   * older release keeps the index current without knowing it (every write names its columns).
   * `json_valid` keeps a damaged row from failing the index build or a later write.
   */
  private ensureHumanIndex(): void {
    if (this.humanIndexed) return;
    const cols = new Set((this.db.prepare("PRAGMA table_xinfo(threads)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("human")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN human INTEGER GENERATED ALWAYS AS (CASE WHEN json_valid(meta) AND substr(json_extract(meta, '$.from.id'), 1, 4) = 'cli:' THEN 1 ELSE 0 END) VIRTUAL");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS threads_human_created ON threads(created_at DESC, thread_id DESC) WHERE human = 1");
    this.humanIndexed = true;
  }

  /**
   * #397: the caller's Threads, newest first: human-started Threads whose current Order one of these
   * owner credentials (one person's: spec 2026-12-19 one person §4.1) owns (`orderOwnerSql`, the rule `cafe cancel` and `stop` authorize with). The walk
   * reads the human-only index and one or two `kv` keys per row, and stops at `limit` matches or
   * after `scan` rows: a Root holds every Host's human rows, and a caller with few matches must not
   * read them all. `partial` then says the walk stopped early and `next` continues it.
   */
  ownedBy(digests: string[], limit = 50, before?: ThreadCursor, scan = 5_000, asName?: string): { threads: ThreadMeta[]; next?: ThreadCursor; partial?: true } {
    this.ensureHumanIndex();
    const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 50;
    const page = before ? "AND (created_at, thread_id) < (?, ?)" : "";
    const cursor = before ? [before.createdAt, before.threadId] : [];
    // The walked window is a co-routine: the outer LIMIT stops it at the n-th match.
    const rows = this.db.prepare(`SELECT meta, created_at, thread_id FROM (
        SELECT meta, created_at, thread_id FROM threads INDEXED BY threads_human_created
        WHERE human = 1 ${page} ORDER BY created_at DESC, thread_id DESC LIMIT ?)
      WHERE ${orderOwnerSql("json_extract(meta, '$.orderId')")} IN (${digests.map(() => "?").join(", ")}) ${asName ? "AND substr(json_extract(meta, '$.from.address'), 1, ?) = ?" : ""}
      ORDER BY created_at DESC, thread_id DESC LIMIT ?`)
      .all(...cursor, scan, ...digests.map((d) => JSON.stringify(d)), ...(asName ? [asName.length + 1, `${asName}@`] : []), n + 1) as Array<{ meta: string; created_at: number; thread_id: string }>;
    const threads = rows.slice(0, n).map((r) => threadMeta(r.meta));
    const last = rows[n - 1];
    if (rows.length > n && last) return { threads, next: { createdAt: last.created_at, threadId: last.thread_id } };
    // Fewer matches than asked: either the end, or the walk reached its bound first.
    const edge = this.db.prepare(`SELECT created_at, thread_id FROM threads INDEXED BY threads_human_created
      WHERE human = 1 ${page} ORDER BY created_at DESC, thread_id DESC LIMIT 1 OFFSET ?`).get(...cursor, scan - 1) as { created_at: number; thread_id: string } | undefined;
    const more = edge && this.db.prepare(`SELECT 1 FROM threads INDEXED BY threads_human_created
      WHERE human = 1 AND (created_at, thread_id) < (?, ?) LIMIT 1`).get(edge.created_at, edge.thread_id);
    return more && edge ? { threads, next: { createdAt: edge.created_at, threadId: edge.thread_id }, partial: true } : { threads };
  }

  /** Published clarifications whose metadata has not yet recorded an answer. */
  unansweredClarifications(): ThreadMeta[] {
    const rows = this.db.prepare(`SELECT meta FROM threads
      WHERE json_extract(meta, '$.clarification.orderId') IS NOT NULL
      AND json_extract(meta, '$.turns') = 1`).all() as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta));
  }

  /** Unfinished threads, in stable creation/id order for keyset recovery pages. */
  openPage(limit: number, after?: { createdAt: number; threadId: string }): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit >= 0 ? Math.min(limit, 10_000) : 1000;
    if (n === 0) return [];
    // `terminal = 0` is exactly routing/delivering/working (the generated column's definition).
    const rows = (after
      ? this.db.prepare("SELECT meta FROM threads WHERE terminal = 0 AND (created_at, thread_id) > (?, ?) ORDER BY created_at ASC, thread_id ASC LIMIT ?").all(after.createdAt, after.threadId, n)
      : this.db.prepare("SELECT meta FROM threads WHERE terminal = 0 ORDER BY created_at ASC, thread_id ASC LIMIT ?").all(n)) as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta));
  }

  /** Terminal Threads missing finalReplyAt, in stable creation/id order for bounded repair pages. */
  terminalPage(limit: number, after?: { createdAt: number; threadId: string }): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit >= 0 ? Math.min(limit, 10_000) : 1000;
    if (n === 0) return [];
    const rows = (after
      ? this.db.prepare("SELECT meta FROM threads WHERE terminal = 1 AND (created_at, thread_id) > (?, ?) AND json_extract(meta, '$.finalReplyAt') IS NULL ORDER BY created_at ASC, thread_id ASC LIMIT ?").all(after.createdAt, after.threadId, n)
      : this.db.prepare("SELECT meta FROM threads WHERE terminal = 1 AND json_extract(meta, '$.finalReplyAt') IS NULL ORDER BY created_at ASC, thread_id ASC LIMIT ?").all(n)) as { meta: string }[];
    return rows.map((row) => threadMeta(row.meta));
  }

  /**
   * #292 (r78): terminal Threads that name a reported Order but carry no `finalReport` in their row,
   * oldest first. Independent of `finalReplyAt` (a reported Thread usually has one).
   */
  reportedWithoutFinalReportPage(limit: number, after?: { createdAt: number; threadId: string }): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 10_000) : 1000;
    const where = "terminal = 1 AND json_extract(meta, '$.reportedOrderId') IS NOT NULL AND json_extract(meta, '$.finalReport') IS NULL";
    const rows = (after
      ? this.db.prepare(`SELECT meta FROM threads WHERE terminal = 1 AND (created_at, thread_id) > (?, ?) AND ${where} ORDER BY created_at ASC, thread_id ASC LIMIT ?`).all(after.createdAt, after.threadId, n)
      : this.db.prepare(`SELECT meta FROM threads WHERE ${where} ORDER BY created_at ASC, thread_id ASC LIMIT ?`).all(n)) as { meta: string }[];
    return rows.map((row) => threadMeta(row.meta));
  }


  write(meta: ThreadMeta): number {
    const json = JSON.stringify(meta);
    // Round 88 (#319 v6 P6.2): keep the per-channel counters current in the same write. The previous
    // row decides whether this is a new Thread, a status change or just an activity bump.
    const prior = this.db.prepare("SELECT channel, status, last_activity, content_activity, parent_thread_id, parent_order_id FROM threads WHERE thread_id = ?").get(meta.threadId) as { channel: string | null; status: string; last_activity: number | null; content_activity: number | null; parent_thread_id: string | null; parent_order_id: string | null } | undefined;
    const columns: Record<string, string | number | null> = {
      status: meta.status,
      channel: meta.channel ?? "default",
      last_activity: meta.lastActivityAt ?? meta.createdAt,
      content_activity: meta.contentActivityAt ?? meta.lastActivityAt ?? meta.createdAt,
      parent_thread_id: meta.parentThreadId ?? null,
      parent_order_id: meta.parentOrderId ?? null,
    };
    if (!prior) {
      this.db
        .prepare("INSERT INTO threads(thread_id, created_at, status, channel, last_activity, content_activity, parent_thread_id, parent_order_id, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(meta.threadId, meta.createdAt, columns.status, columns.channel, columns.last_activity, columns.content_activity, columns.parent_thread_id, columns.parent_order_id, json);
    } else {
      // Round 92 (#319 v9): SET only the indexed columns whose value changed. SQLite rewrites every
      // index that names an assigned column whether or not the value moved, and `threads` carries
      // eleven secondary indexes: the old upsert assigned all six columns on every activity bump.
      const changed = Object.keys(columns).filter((name) => (prior as Record<string, unknown>)[name] !== columns[name]);
      this.db
        .prepare(`UPDATE threads SET meta = ?${changed.map((name) => `, ${name} = ?`).join("")} WHERE thread_id = ?`)
        .run(json, ...changed.map((name) => columns[name]!), meta.threadId);
    }
    this.bumpChannelStats(meta, prior, +1);
    // #255: refresh the participant index alongside the row. A caller may already hold a
    // transaction, so this is one statement, never a nested BEGIN.
    this.writeParticipants(meta.threadId, threadParticipants(meta));
    return Buffer.byteLength(json);
  }

  /**
   * Round 88 (#319 v6 P6.2): one upsert per Thread write instead of a full-table GROUP BY per list.
   *
   * The counters are derived and rebuildable: `channelStats()`/`channelOutcomes()` fall back to the
   * table when no counter row exists (a home written before this table). Only counts live here —
   * the activity columns are answered by an indexed MAX, so deletes and old-timestamp re-projections
   * stay correct without a scan.
   */
  bumpChannelStats(meta: ThreadMeta, prior: { channel: string | null; status: string; last_activity?: number | null; content_activity?: number | null } | undefined, sign: 1 | -1, deferTimes = false): void {
    const channel = meta.channel ?? "default";
    const bucket = (status: string) => (status === "done" || status === "failed" || status === "cancelled" ? status : "open");
    if (sign === -1) {
      const priorChannel = prior?.channel ?? channel;
      this.db.prepare(`UPDATE channel_stats SET threads = MAX(0, threads - 1), ${bucket(prior?.status ?? meta.status)} = MAX(0, ${bucket(prior?.status ?? meta.status)} - 1) WHERE channel = ?`).run(priorChannel);
      this.db.prepare("DELETE FROM channel_stats WHERE channel = ? AND threads = 0").run(priorChannel);
      // Round 91 (review): a bulk delete deferred this so the channel is rescanned once, not once
      // per deleted Thread — the caller refreshes the affected channels after its loop.
      if (!deferTimes) this.refreshChannelTimes(priorChannel);
      return;
    }
    this.db.prepare("INSERT INTO channel_stats(channel, threads) VALUES (?, 0) ON CONFLICT(channel) DO NOTHING").run(channel);
    if (!prior) {
      this.db.prepare(`UPDATE channel_stats SET threads = threads + 1, ${bucket(meta.status)} = ${bucket(meta.status)} + 1 WHERE channel = ?`).run(channel);
      this.stampChannelTimes(channel, meta);
      return;
    }
    const priorChannel = prior.channel ?? "default";
    if (priorChannel !== channel) {
      this.db.prepare(`UPDATE channel_stats SET threads = MAX(0, threads - 1), ${bucket(prior.status)} = MAX(0, ${bucket(prior.status)} - 1) WHERE channel = ?`).run(priorChannel);
      this.db.prepare("DELETE FROM channel_stats WHERE channel = ? AND threads = 0").run(priorChannel);
      this.db.prepare(`UPDATE channel_stats SET threads = threads + 1, ${bucket(meta.status)} = ${bucket(meta.status)} + 1 WHERE channel = ?`).run(channel);
      // A move leaves both partitions: recompute so neither keeps the moved Thread's time.
      this.refreshChannelTimes(priorChannel);
      this.refreshChannelTimes(channel);
      return;
    }
    if (bucket(prior.status) !== bucket(meta.status)) {
      this.db.prepare(`UPDATE channel_stats SET ${bucket(prior.status)} = MAX(0, ${bucket(prior.status)} - 1), ${bucket(meta.status)} = ${bucket(meta.status)} + 1 WHERE channel = ?`).run(channel);
    }
    // Round 91 (#319 v8 A2): stamp, do not rescan. `lastActivityAt` moves forward on the live path, so
    // a `MAX(...)` update is exact and costs one indexed row write instead of two full-channel scans
    // per metadata write (the old `MAX(COALESCE(...))` was 1.7 ms of the 4.4 ms putThread at 2,000
    // Threads). It is NOT monotone in general — a delayed backfill or a recovery replay can rewrite
    // an older timestamp — so when this Thread's own value went backwards, the channel may have lost
    // its maximum and is recomputed. Only that one channel, and only on that rarer path.
    if (prior.last_activity !== undefined && prior.last_activity !== null && (meta.lastActivityAt ?? meta.createdAt) < prior.last_activity
      || prior.content_activity !== undefined && prior.content_activity !== null && (meta.contentActivityAt ?? meta.lastActivityAt ?? meta.createdAt) < prior.content_activity) {
      this.refreshChannelTimes(channel);
      return;
    }
    this.stampChannelTimes(channel, meta);
  }

  /**
   * Round 91 (#319 v8 A2): fold one Thread's activity into its channel's counters.
   *
   * `MAX` keeps this exact even when a delayed backfill re-projects an older timestamp: the channel's
   * value only ever moves to the greater of the two. Deletion and a channel move cannot be handled by
   * folding (the removed Thread may have been the maximum), so those two paths still recompute.
   */
  private stampChannelTimes(channel: string, meta: ThreadMeta): void {
    const last = meta.lastActivityAt ?? meta.createdAt;
    const content = meta.contentActivityAt ?? meta.lastActivityAt ?? meta.createdAt;
    this.db.prepare("UPDATE channel_stats SET last_activity = MAX(last_activity, ?), content_activity = MAX(content_activity, ?) WHERE channel = ?")
      .run(last, content, channel);
  }

  /**
   * Recompute one channel's two time columns from the table. An indexed MAX over
   * `(channel, last_activity DESC)` / `(channel, content_activity DESC)`, so this is a seek, not a
   * scan, and it is exact — the reason the columns live here rather than being stamped with `MAX()`.
   */
  refreshChannelTimes(channel: string): void {
    const row = this.db.prepare(
      "SELECT MAX(COALESCE(last_activity, created_at)) AS at, MAX(COALESCE(content_activity, last_activity, created_at)) AS content FROM threads WHERE channel = ?",
    ).get(channel) as { at: number | null; content: number | null } | undefined;
    if (!row) return;
    this.db.prepare("UPDATE channel_stats SET last_activity = ?, content_activity = ? WHERE channel = ?").run(row.at ?? 0, row.content ?? 0, channel);
  }

  /** Replace one Thread's participant set, writing only the rows that changed (#255, #319 v8 A3). */
  writeParticipants(threadId: string, ids: readonly string[]): void {
    // Round 91: this ran on every metadata write (≈150 ms coalesced per event), and each call was a
    // DELETE of the whole set plus one INSERT per id — 1.7 ms of the 4.4 ms putThread with 52
    // participants. Most writes (an activity bump, a status change) do not change the set at all, so
    // the common case is now a read of a small index range and no write.
    const next = new Set(ids);
    const current = new Set((this.db.prepare("SELECT agent_id FROM thread_participants WHERE thread_id = ?").all(threadId) as { agent_id: string }[]).map((r) => r.agent_id));
    if (next.size === current.size && [...next].every((id) => current.has(id))) return;
    const json = JSON.stringify([...next]);
    this.db.prepare("DELETE FROM thread_participants WHERE thread_id = ? AND agent_id NOT IN (SELECT value FROM json_each(?))").run(threadId, json);
    this.db.prepare("INSERT OR IGNORE INTO thread_participants(thread_id, agent_id) SELECT ?, value FROM json_each(?)").run(threadId, json);
  }



  /** #255: Threads one Agent took part in (asked, answered or declined), newest first.
   * #319 v17 §3.C: `EXISTS` instead of `IN (subquery)` — `IN` materialised every Thread the Agent
   * joined and sorted them (55.9 ms at 10k Threads); `EXISTS` seeks the Threads' creation order and
   * stops at the page (1.8 ms, same rows: the participant key makes each Thread appear once). */
  listByParticipant(agentId: string, limit = 200, before = Number.MAX_SAFE_INTEGER, beforeId?: string): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit >= 0 ? Math.min(limit, 10_000) : 200;
    const at = Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER;
    const filters = ["EXISTS (SELECT 1 FROM thread_participants p WHERE p.thread_id = threads.thread_id AND p.agent_id = ?)"];
    const params: Array<string | number> = [agentId];
    if (beforeId === undefined) { filters.push("created_at < ?"); params.push(at); }
    else { filters.push("(created_at, thread_id) < (?, ?)"); params.push(at, beforeId); }
    const rows = this.db.prepare(`SELECT meta FROM threads WHERE ${filters.join(" AND ")} ORDER BY created_at DESC, thread_id DESC LIMIT ?`)
      .all(...params, n) as { meta: string }[];
    return rows.map(({ meta }) => threadMeta(meta));
  }

  get(threadId: string): ThreadMeta | undefined {
    const row = this.db.prepare("SELECT meta FROM threads WHERE thread_id = ?").get(threadId) as { meta: string } | undefined;
    return row ? (threadMeta(row.meta)) : undefined;
  }

  /** #319 v16 §4.6: whether the Thread exists here (one key read, no decode). */
  exists(threadId: string): boolean {
    return this.db.prepare("SELECT 1 FROM threads WHERE thread_id = ?").get(threadId) !== undefined;
  }

  /** Check only the stored turn identity, without materializing Thread history summaries in JS. */
  isCurrentOrder(threadId: string, orderId: string): boolean {
    return this.db.prepare("SELECT 1 FROM threads WHERE thread_id = ? AND json_extract(meta, '$.orderId') = ?")
      .get(threadId, orderId) !== undefined;
  }

  /** Batch current Order lookups without holding the whole decoded page in memory. */
  currentOrderIds(threadIds: readonly string[]): Map<string, string> {
    const result = new Map<string, string>();
    // Round 91: one statement for the whole page. The 32-chunk loop existed to stay under SQLite's
    // old 999-variable default; node:sqlite's limit is far higher (32,766), and a projection page is
    // bounded at 1,000 rows, so chunking only multiplied statements.
    if (!threadIds.length) return result;
    // Round 92 (#319 v9): only the Order ID leaves SQLite. Decoding each whole row in JS to read one
    // field cost ~0.08 ms a row — a quarter of a 200-row snapshot.
    const rows = this.db.prepare(`SELECT thread_id, json_extract(meta, '$.orderId') AS order_id FROM threads WHERE thread_id IN (${threadIds.map(() => "?").join(",")})`)
      .all(...threadIds) as { thread_id: string; order_id: string | null }[];
    for (const row of rows) if (typeof row.order_id === "string") result.set(row.thread_id, row.order_id);
    return result;
  }

  /** Cheap count for /api/health; never loads the metadata payloads. */
  count(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM threads").get() as { n: number }).n;
  }

  /** Threads in one status, oldest first, in (created_at, thread_id) keyset pages (one-time passes). */
  statusPage(status: string, limit: number, after?: { createdAt: number; threadId: string }): ThreadMeta[] {
    const where = statusFilter(status);
    const rows = (after
      ? this.db.prepare(`SELECT meta FROM threads WHERE ${where.sql} AND (created_at, thread_id) > (?, ?) ORDER BY created_at, thread_id LIMIT ?`).all(...where.params, after.createdAt, after.threadId, limit)
      : this.db.prepare(`SELECT meta FROM threads WHERE ${where.sql} ORDER BY created_at, thread_id LIMIT ?`).all(...where.params, limit)) as { meta: string }[];
    return rows.map((row) => threadMeta(row.meta));
  }

  /** Newest first. A timestamp-only cursor still excludes the entire boundary timestamp. */
  list(limit = 200, status?: string, before = Number.MAX_SAFE_INTEGER, beforeId?: string): ThreadMeta[] {
    return this.listThreadsByCreation(limit, status, before, beforeId);
  }

  private listThreadsByCreation(limit: number, status: string | undefined, before: number, beforeId?: string, channel?: string): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit >= 0 ? Math.min(limit, 10_000) : 200;
    const at = Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER;
    const filters = [beforeId === undefined ? "created_at < ?" : "(created_at, thread_id) < (?, ?)"];
    const params: Array<string | number> = beforeId === undefined ? [at] : [at, beforeId];
    if (status) { const where = statusFilter(status); filters.push(where.sql); params.push(...where.params); }
    if (channel) { filters.push("channel = ?"); params.push(channel); }
    const rows = this.db.prepare(`SELECT meta FROM threads WHERE ${filters.join(" AND ")} ORDER BY created_at DESC, thread_id DESC LIMIT ?`)
      .all(...params, n) as { meta: string }[];
    return rows.map(({ meta }) => threadMeta(meta));
  }


  /**
   * Clarification/assignment sub-Threads of one Thread, newest first (v4-13, #112).
   * #134: an explicit `(created_at, thread_id)` cursor, so same-millisecond children are not
   * skipped at a page boundary; `limit + 1` lets the caller detect `hasMore`.
   */
  listByParent(parentThreadId: string, limit = 200, beforeId?: string): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit >= 0 ? Math.min(limit, 10_000) : 200;
    const rows = (beforeId === undefined
      ? this.db.prepare("SELECT meta, created_at, thread_id FROM threads WHERE parent_thread_id = ? ORDER BY created_at DESC, thread_id DESC LIMIT ?")
        .all(parentThreadId, n)
      : this.db.prepare("SELECT meta, created_at, thread_id FROM threads WHERE parent_thread_id = ? AND (created_at, thread_id) < (?, ?) ORDER BY created_at DESC, thread_id DESC LIMIT ?")
        .all(parentThreadId, this.childCreatedAt(parentThreadId, beforeId) ?? unknownChildCursor(parentThreadId, beforeId), beforeId, n)) as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta));
  }

  /**
   * The created_at of a linked child of `parentThreadId`, for a `(created_at, thread_id)` cursor;
   * undefined when this Home holds no such child (unknown, deleted, or another Thread's).
   */
  childCreatedAt(parentThreadId: string, threadId: string): number | undefined {
    const row = this.db.prepare("SELECT created_at FROM threads WHERE parent_thread_id = ? AND thread_id = ?").get(parentThreadId, threadId) as { created_at: number } | undefined;
    return row?.created_at;
  }

  /** Next exact parent referenced by a retained child. The children index can seek past all ties. */
  nextDependencyParentOrder(threadId: string, after?: string): string | undefined {
    const row = (after === undefined
      ? this.db.prepare("SELECT parent_order_id AS id FROM threads WHERE parent_thread_id = ? AND parent_order_id IS NOT NULL ORDER BY parent_order_id LIMIT 1").get(threadId)
      : this.db.prepare("SELECT parent_order_id AS id FROM threads WHERE parent_thread_id = ? AND parent_order_id > ? ORDER BY parent_order_id LIMIT 1").get(threadId, after)) as { id: string } | undefined;
    return row?.id;
  }

  /** For one synchronous observation only. SQLite may reuse rowids across observations. */
  dependencyChildren(threadId: string, orderId: string, limit: number, after?: DependencyRow): DependencyRow[] {
    const select = "SELECT CAST(rowid AS TEXT) AS rowKey, created_at AS at, thread_id AS id FROM threads WHERE parent_thread_id = ? AND parent_order_id = ?";
    const ordered = "ORDER BY created_at DESC, rowid LIMIT ?";
    if (!after) return this.db.prepare(`${select} ${ordered}`).all(threadId, orderId, limit) as unknown as DependencyRow[];
    const tied = this.db.prepare(`${select} AND created_at = ? AND rowid > ? ORDER BY rowid LIMIT ?`)
      .all(threadId, orderId, after.at, BigInt(after.rowKey), limit) as unknown as DependencyRow[];
    if (tied.length === limit) return tied;
    const older = this.db.prepare(`${select} AND created_at < ? ${ordered}`)
      .all(threadId, orderId, after.at, limit - tied.length) as unknown as DependencyRow[];
    return [...tied, ...older];
  }

  /** Children of one exact parent Order, newest first; limit+1 lets callers detect truncation. */
  listByParentOrder(parentThreadId: string, parentOrderId: string, limit = 10_001): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 10_001) : 10_001;
    const query = this.db.prepare("SELECT meta FROM threads WHERE parent_thread_id = ? AND parent_order_id = ? ORDER BY created_at DESC LIMIT ?");
    const rows = query.all(parentThreadId, parentOrderId, n) as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta));
  }

  /** #317: whether any Thread of the channel is still open — an existence check, never a page. */
  hasOpenIn(channel: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM threads WHERE channel = ? AND status IN ('routing', 'delivering', 'working') LIMIT 1").get(channel);
  }

  /**
   * Round 91 (#319 v8 B2): the child rows `projectTaskMetas` needs for a whole page, in two
   * statements instead of two per Thread.
   *
   * A list projection asked `listThreadsByParent(t, 10_000)` (or the exact-Order form) once per row —
   * 200 indexed queries and up to 10,000 decoded children each for a snapshot. This answers the same
   * two questions for every parent at once, with a per-parent cap; a parent whose children are
   * truncated is reported so callers can keep their "partial" semantics.
   */
  childrenForParents(
    parents: ReadonlyArray<{ threadId: string; orderId?: string }>,
    opts: { cap?: number } = {},
  ): Map<string, { children: ThreadMeta[]; partial: boolean }> {
    const cap = opts.cap ?? 10_001;
    const out = new Map<string, { children: ThreadMeta[]; partial: boolean }>();
    if (!parents.length) return out;
    const ids = [...new Set(parents.map((p) => p.threadId))];
    // Exact (thread, order) parents ask only for that turn's children; everything else asks for the
    // Thread's children. The set is small (one page), so one statement per kind is enough.
    const exact = new Map(parents.filter((p) => p.orderId).map((p) => [p.threadId, p.orderId!]));
    const loose = ids.filter((id) => !exact.has(id));
    const byParent = new Map<string, ThreadMeta[]>();
    const note = (parentId: string, rows: { meta: string }[]) => {
      const existing = byParent.get(parentId) ?? [];
      for (const row of rows) existing.push(threadMeta(row.meta));
      byParent.set(parentId, existing);
    };
    if (loose.length) {
      // One loose parent needs no partition. Let the index and LIMIT stop the read at the
      // cutoff. Keep the window rule for cap values that SQLite LIMIT cannot represent.
      const rows = (loose.length === 1 && Number.isSafeInteger(cap) && cap >= 0
        ? this.db.prepare(`SELECT parent_thread_id AS pid, meta FROM threads
             WHERE parent_thread_id = ? ORDER BY created_at DESC, thread_id DESC LIMIT ?`).all(loose[0]!, cap)
        : this.db.prepare(
          `SELECT parent_thread_id AS pid, meta FROM (
             SELECT parent_thread_id, meta, ROW_NUMBER() OVER (PARTITION BY parent_thread_id ORDER BY created_at DESC, thread_id DESC) AS rn
               FROM threads WHERE parent_thread_id IN (${loose.map(() => "?").join(", ")})
           ) WHERE rn <= ?`,
        ).all(...loose, cap)) as Array<{ pid: string; meta: string }>;
      const grouped = new Map<string, { meta: string }[]>();
      for (const row of rows) {
        const list = grouped.get(row.pid);
        if (list) list.push(row);
        else grouped.set(row.pid, [row]);
      }
      for (const [pid, list] of grouped) note(pid, list);
    }
    // Several parents in one page can name the same Order (a repeated request, or two views of one
    // turn), so the exact form is grouped into one statement per distinct Order rather than one per
    // parent — otherwise a page would issue 65 queries where 2 suffice.
    const exactByOrder = new Map<string, string[]>();
    for (const [threadId, orderId] of exact) {
      const list = exactByOrder.get(orderId);
      if (list) list.push(threadId);
      else exactByOrder.set(orderId, [threadId]);
    }
    for (const [orderId, threadIds] of exactByOrder) {
      const rows = this.db.prepare(
        `SELECT parent_thread_id AS pid, meta FROM threads
          WHERE parent_thread_id IN (${threadIds.map(() => "?").join(", ")}) AND parent_order_id = ?
          ORDER BY created_at DESC`,
      ).all(...threadIds, orderId) as Array<{ pid: string; meta: string }>;
      for (const row of rows) {
        const existing = byParent.get(row.pid) ?? [];
        existing.push(threadMeta(row.meta));
        byParent.set(row.pid, existing);
      }
    }
    for (const id of ids) {
      const children = byParent.get(id) ?? [];
      out.set(id, { children, partial: children.length >= cap });
    }
    return out;
  }

  /** Newest first, restricted to one channel (v4-11). */
  listIn(channel: string, limit = 200, status?: string, before = Number.MAX_SAFE_INTEGER, beforeId?: string): ThreadMeta[] {
    return this.listThreadsByCreation(limit, status, before, beforeId, channel);
  }

  /**
   * One channel's Threads by last activity, newest first (v4-12). `after`/`before` are activity
   * cursors (exclusive). This is the observer/digest view: a reply on an old Thread belongs here
   * even when the Thread is far outside the newest-created window.
   */
  listInByActivity(channel: string, opts: { after?: number; before?: number; cursor?: { at: number; threadId: string }; limit?: number; content?: boolean } = {}): ThreadMeta[] {
    const n = Number.isInteger(opts.limit) && (opts.limit ?? 0) > 0 ? Math.min(opts.limit!, 10_000) : 200;
    const after = Number.isFinite(opts.after) && (opts.after ?? 0) > 0 ? opts.after! : 0;
    const before = Number.isFinite(opts.before) ? opts.before! : Number.MAX_SAFE_INTEGER;
    const args = opts.cursor ? [opts.cursor.at, opts.cursor.threadId] : [];
    // #261: the observer digest asks for `content` so a heartbeat cannot re-open a Thread.
    const col = opts.content ? "content_activity" : "last_activity";
    const cursorFilter = opts.cursor ? ` AND (${col}, thread_id) < (?, ?)` : "";
    const rows = this.db
      .prepare(`SELECT meta FROM threads WHERE channel = ? AND ${col} > ? AND ${col} < ?${cursorFilter} ORDER BY ${col} DESC, thread_id DESC LIMIT ?`)
      .all(channel, after, before, ...args, n) as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta));
  }

  /**
   * #132: the observer digest's forward page — content activity strictly after the composite cursor
   * `(at, threadId)`, OLDEST first. A bare timestamp with `>` skipped Threads tied at the cursor's
   * millisecond, and a newest-first page dropped a backlog older than the page.
   */
  listInByContentAfter(channel: string, cursor: { at: number; threadId: string }, limit = 200): ThreadMeta[] {
    const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 10_000) : 200;
    const rows = this.db
      .prepare("SELECT meta FROM threads WHERE channel = ? AND (content_activity, thread_id) > (?, ?) ORDER BY content_activity ASC, thread_id ASC LIMIT ?")
      .all(channel, cursor.at, cursor.threadId, n) as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta));
  }

  /** v4-23: whether any Thread was ever written to this channel (indexed; one row at most). */
  channelHasAny(channel: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM threads WHERE channel = ? LIMIT 1").get(channel);
  }

  /** Per-channel counts for /api/channels (v4-11). */
  channelStats(): { channel: string; threads: number; lastActivityAt: number; contentActivityAt: number }[] {
    // Round 88 (#319 v6 P6.2): one row per channel instead of a full-table GROUP BY per list request.
    // A delete or a channel move recomputes that channel's two time columns from the table (an
    // indexed MAX), so `MAX` here is exact even when a Thread is removed or re-projected.
    const rows = this.db.prepare("SELECT channel, threads, last_activity, content_activity FROM channel_stats").all() as {
      channel: string; threads: number; last_activity: number; content_activity: number;
    }[];
    if (!rows.length) return this.channelStatsFromTable();
    // #119/#261: `contentActivityAt` ignores lease events, so a heartbeat is not "the channel was used".
    return rows.map((r) => ({ channel: r.channel, threads: r.threads, lastActivityAt: r.last_activity, contentActivityAt: r.content_activity }));
  }

  /** The full-table answer, kept for the one-time rebuild and as a correctness oracle in tests. */
  channelStatsFromTable(): { channel: string; threads: number; lastActivityAt: number; contentActivityAt: number }[] {
    const rows = this.db.prepare("SELECT COALESCE(channel, 'default') AS channel, COUNT(*) AS n, MAX(COALESCE(last_activity, created_at)) AS at, MAX(COALESCE(content_activity, last_activity, created_at)) AS content FROM threads GROUP BY COALESCE(channel, 'default')").all() as {
      channel: string;
      n: number;
      at: number;
      content: number;
    }[];
    return rows.map((r) => ({ channel: r.channel, threads: r.n, lastActivityAt: r.at, contentActivityAt: r.content }));
  }


  /** Terminal outcome counts per channel, so a health view can show a failure rate (#190). */
  channelOutcomes(): Map<string, { done: number; failed: number; cancelled: number; open: number }> {
    const rows = this.db.prepare("SELECT channel, done, failed, cancelled, open FROM channel_stats").all() as {
      channel: string; done: number; failed: number; cancelled: number; open: number;
    }[];
    if (!rows.length) return this.channelOutcomesFromTable();
    return new Map(rows.map((row) => [row.channel, { done: row.done, failed: row.failed, cancelled: row.cancelled, open: row.open }]));
  }

  /** The full-table answer, kept for the rebuild and as a correctness oracle in tests. */
  channelOutcomesFromTable(): Map<string, { done: number; failed: number; cancelled: number; open: number }> {
    const rows = this.db.prepare("SELECT COALESCE(channel, 'default') AS channel, status AS status, COUNT(*) AS n FROM threads GROUP BY COALESCE(channel, 'default'), status").all() as {
      channel: string;
      status: string;
      n: number;
    }[];
    const out = new Map<string, { done: number; failed: number; cancelled: number; open: number }>();
    for (const row of rows) {
      const entry = out.get(row.channel) ?? { done: 0, failed: 0, cancelled: 0, open: 0 };
      if (row.status === "done" || row.status === "failed" || row.status === "cancelled") entry[row.status] += row.n;
      else entry.open += row.n;
      out.set(row.channel, entry);
    }
    return out;
  }

  /** Rows whose last activity is older than the cutoff and that already finished (#34: push both filters to SQL). */
  stale(cutoff: number, statuses: ThreadMeta["status"][] = ["done", "failed", "cancelled"]): ThreadMeta[] {
    if (!statuses.length) return [];
    const rows = this.db
      .prepare(`SELECT meta FROM threads WHERE created_at < ? AND status IN (${statuses.map(() => "?").join(", ")})`)
      .all(cutoff, ...statuses) as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta)).filter((m) => (m.lastActivityAt ?? m.createdAt) < cutoff);
  }


  /** Every thread, newest first (for full-text search over the JSONL files). */
  all(): ThreadMeta[] {
    return (this.db.prepare("SELECT meta FROM threads ORDER BY created_at DESC").all() as { meta: string }[]).map((r) => threadMeta(r.meta));
  }

  /** Build the derived counters from the table (statements; `Store.rebuildChannelStats` owns the transaction). */
  rebuildChannelStats(): void {
    this.db.exec("DELETE FROM channel_stats");
    const rows = this.db.prepare("SELECT COALESCE(channel, 'default') AS channel, status AS status, COUNT(*) AS n FROM threads GROUP BY COALESCE(channel, 'default'), status").all() as {
      channel: string; status: string; n: number;
    }[];
    const channels = new Set<string>();
    for (const row of rows) {
      const bucket = row.status === "done" || row.status === "failed" || row.status === "cancelled" ? row.status : "open";
      this.db.prepare("INSERT INTO channel_stats(channel, threads) VALUES (?, 0) ON CONFLICT(channel) DO NOTHING").run(row.channel);
      this.db.prepare(`UPDATE channel_stats SET threads = threads + ?, ${bucket} = ${bucket} + ? WHERE channel = ?`).run(row.n, row.n, row.channel);
      channels.add(row.channel);
    }
    for (const channel of channels) this.refreshChannelTimes(channel);
  }

  /** Every Thread in `(created_at, thread_id)` order, one keyset page at a time (participant backfill). */
  page(after: { createdAt: number; threadId: string } | undefined, limit: number): ThreadMeta[] {
    const rows = this.db.prepare(
      `SELECT meta FROM threads ${after ? "WHERE (created_at, thread_id) > (?, ?)" : ""} ORDER BY created_at, thread_id LIMIT ?`,
    ).all(...(after ? [after.createdAt, after.threadId] : []), limit) as { meta: string }[];
    return rows.map((row) => threadMeta(row.meta));
  }
}

/**
 * Round 99 (schema v3): a status filter the planner can serve without a full status index. A partial
 * index is used only when the query's WHERE implies the index's, which a bound `?` never does, so the
 * two rare terminal statuses are written as literals (from this fixed list only); an open status adds
 * `terminal = 0` for `threads_open_created`; `done` is dense and reads the creation index.
 */
const RARE_STATUSES = new Set(["failed", "cancelled"]);
const OPEN_STATUSES = new Set(["routing", "delivering", "working"]);
function statusFilter(status: string): { sql: string; params: string[] } {
  if (RARE_STATUSES.has(status)) return { sql: `status = '${status}'`, params: [] };
  if (OPEN_STATUSES.has(status)) return { sql: "status = ? AND terminal = 0", params: [status] };
  return { sql: "status = ?", params: [status] };
}
