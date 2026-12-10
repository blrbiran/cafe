import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { orderReplyView } from "@cafe/protocol";
import { threadMeta, type SqliteDb } from "./core.ts";

/**
 * Round 90 (#319 v7 D1): the search index, split out of the `Store` monolith.
 *
 * Round 104 (#319 v18 §3.C, schema v11): the FTS table is **contentless** (`content=''`,
 * `contentless_delete=1`). It used to store a second copy of every searchable text (14.4% of the
 * deterministic write pages); it now stores only the trigram index, keyed by an integer rowid whose
 * metadata lives in `search_meta`. Readers reassemble the text from the `events` row they already
 * have, so nothing is stored twice. `search_indexed` remains the per-event "already indexed" mark
 * and `search_backfilled_threads` the per-Thread backfill marker.
 */
export class SearchIndex {
  private readonly upsert?: (env: ThreadEnvelope, hit: { who: string; text: string }) => void;
  private readonly db: SqliteDb;
  /**
   * Round 93 (write-amplification spec): the index is a catch-up projection of `events`; every read
   * brings it current first, so a search never misses an event that committed before it was asked.
   */
  private readonly catchUp: () => void;

  constructor(db: SqliteDb, catchUp: () => void = () => {}) {
    this.db = db;
    this.catchUp = catchUp;
    const seen = db.prepare("SELECT 1 FROM search_indexed WHERE event_id = ?");
    const mark = db.prepare("INSERT OR IGNORE INTO search_indexed(event_id, thread_id) VALUES (?, ?)");
    const meta = db.prepare("INSERT INTO search_meta(event_id, thread_id, order_id, who, at) VALUES (?, ?, ?, ?, ?)");
    const insert = db.prepare("INSERT INTO search_index(rowid, text) VALUES (?, ?)");
    this.upsert = (env, hit) => {
      if (seen.get(env.eventId)) return;
      const rowid = Number(meta.run(env.eventId, env.threadId, env.orderId, hit.who, env.at).lastInsertRowid);
      insert.run(rowid, hit.text);
      mark.run(env.eventId, env.threadId);
    };
  }

  /** The searchable text of an event: the question, a Barista reply, or a result report; undefined otherwise. */
  static textOf(env: ThreadEnvelope): { who: string; text: string } | undefined {
    const ev = env.event;
    if (ev.type === "order.created" || ev.type === "order.replaced") return { who: ev.order.from.address, text: ev.order.body };
    if (ev.type === "order.reported") return { who: ev.agentId, text: ev.text };
    const reply = orderReplyView(ev);
    return reply ? { who: reply.agentId, text: reply.text } : undefined;
  }

  /** The hit's indexed text, rebuilt from the event row (the FTS table keeps no copy). */
  private textOfStored(json: string): string | undefined {
    let env: ThreadEnvelope;
    try {
      env = JSON.parse(json) as ThreadEnvelope;
    } catch {
      return undefined;
    }
    const own = SearchIndex.textOf(env);
    if (own?.text) return own.text;
    // A protocol-6 accepted decision stores a reference, not the answer: the reply row it names is
    // the text this row was indexed with (`payload` is hydrated at index time).
    if (env.event.type === "order.final-accepted" && env.event.replyEventId) {
      const row = this.db.prepare("SELECT json FROM events WHERE event_id = ?").get(env.event.replyEventId) as { json: string } | undefined;
      if (!row) return undefined;
      try {
        const reply = JSON.parse(row.json) as ThreadEnvelope;
        // The reply row itself carries the text even when `awaitingOwner` hides it from the view.
        return reply.event.type === "order.replied" ? reply.event.text : undefined;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  /** Index one event. `who` resolves an agent id to its display address. */
  indexEvent(env: ThreadEnvelope, who: (agentId: string) => string): void {
    const hit = SearchIndex.textOf(env);
    if (!hit?.text) return;
    this.upsert!(env, { who: who(hit.who), text: hit.text });
  }

  /** Whether the FTS index has an entry for this event (a Thread migrated before indexing). */
  isIndexed(eventId: string): boolean {
    this.catchUp();
    return !!this.db.prepare("SELECT 1 FROM search_indexed WHERE event_id = ?").get(eventId);
  }

  /** Number of indexed events, for diagnostics. */
  countIndexed(): number {
    this.catchUp();
    return (this.db.prepare("SELECT COUNT(*) AS n FROM search_indexed").get() as { n: number }).n;
  }

  /** Drop all index rows for a Thread (prune). A contentless FTS row is deleted by rowid. */
  unindexThread(threadId: string): void {
    this.db.prepare("DELETE FROM search_index WHERE rowid IN (SELECT rowid FROM search_meta WHERE thread_id = ?)").run(threadId);
    this.db.prepare("DELETE FROM search_meta WHERE thread_id = ?").run(threadId);
    this.db.prepare("DELETE FROM search_indexed WHERE thread_id = ?").run(threadId);
  }

  /** Threads requiring search-index work, oldest first (the one-time backfill marker is the key). */
  threadsNeedingIndex(limit: number): ThreadMeta[] {
    const rows = this.db
      .prepare("SELECT meta FROM threads WHERE thread_id NOT IN (SELECT thread_id FROM search_backfilled_threads) ORDER BY created_at ASC LIMIT ?")
      .all(limit) as { meta: string }[];
    return rows.map((r) => threadMeta(r.meta));
  }

  /** Mark a Thread scanned for report events during the bounded search-index upgrade. */
  markSearchBackfilled(threadId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO search_backfilled_threads(thread_id) VALUES (?)").run(threadId);
  }

  /** Substring search over the FTS trigram index. A query shorter than 3 chars yields `short: true`. */
  searchIndex(q: string, limit: number, channel?: string): { hits: { eventId: string; threadId: string; orderId: string; who: string; at: number; text: string }[]; short: boolean } {
    if (q.length < 3) return { hits: [], short: true };
    this.catchUp();
    const phrase = `"${q.replace(/"/g, '""')}"`;
    const sql = `SELECT sm.event_id, sm.thread_id, sm.order_id, sm.who, sm.at, e.json
      FROM search_index si
      JOIN search_meta sm ON sm.rowid = si.rowid
      JOIN events e ON e.event_id = sm.event_id
      ${channel ? "JOIN threads t ON t.thread_id = sm.thread_id" : ""}
      WHERE si.search_index MATCH ?${channel ? " AND t.channel = ?" : ""}
      ORDER BY sm.at DESC LIMIT ?`;
    let rows: { event_id: string; thread_id: string; order_id: string; who: string; at: number; json: string }[];
    try {
      const n = Math.max(1, limit) * 20;
      rows = (channel ? this.db.prepare(sql).all(phrase, channel, n) : this.db.prepare(sql).all(phrase, n)) as typeof rows;
    } catch {
      return { hits: [], short: false };
    }
    const hits: { eventId: string; threadId: string; orderId: string; who: string; at: number; text: string }[] = [];
    for (const r of rows) {
      const text = this.textOfStored(r.json);
      if (!text) continue;
      hits.push({ eventId: r.event_id, threadId: r.thread_id, orderId: r.order_id, who: r.who, at: Number(r.at), text });
    }
    return { hits, short: false };
  }
}