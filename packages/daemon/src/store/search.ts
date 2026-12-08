import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { orderReplyView } from "@cafe/protocol";
import { threadMeta, type SqliteDb } from "./core.ts";

/**
 * Round 90 (#319 v7 D1): the search index, split out of the `Store` monolith.
 *
 * This is the first domain slice of the store split: it depends only on the database handle and the
 * row→ThreadMeta decoder, never on the journal/importer/counters. `Store` keeps thin same-name
 * methods so no caller or test changes. The FTS schema itself stays in `Store.initialize()`.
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
    const insert = db.prepare("INSERT INTO search_index(event_id, thread_id, order_id, who, at, text) VALUES (?, ?, ?, ?, ?, ?)");
    this.upsert = (env, hit) => {
      if (seen.get(env.eventId)) return;
      mark.run(env.eventId, env.threadId);
      insert.run(env.eventId, env.threadId, env.orderId, hit.who, env.at, hit.text);
    };
  }

  /** The searchable text of an event: the question, a Barista reply, or a result report; undefined otherwise. */
  private searchable(env: ThreadEnvelope, who: (agentId: string) => string): { who: string; text: string } | undefined {
    const ev = env.event;
    if (ev.type === "order.created" || ev.type === "order.replaced") return { who: ev.order.from.address, text: ev.order.body };
    if (ev.type === "order.reported") return { who: who(ev.agentId), text: ev.text };
    const reply = orderReplyView(ev);
    return reply ? { who: who(reply.agentId), text: reply.text } : undefined;
  }

  /** Index one event. `who` resolves an agent id to its display address. */
  indexEvent(env: ThreadEnvelope, who: (agentId: string) => string): void {
    const hit = this.searchable(env, who);
    if (!hit?.text) return;
    this.upsert!(env, hit);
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

  /** Drop all index rows for a Thread (prune). */
  unindexThread(threadId: string): void {
    this.db.prepare("DELETE FROM search_index WHERE thread_id = ?").run(threadId);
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
    let rows: { event_id: string; thread_id: string; order_id: string; who: string; at: string; text: string }[];
    try {
      rows = (
        channel
          ? this.db
              .prepare(
                "SELECT si.event_id, si.thread_id, si.order_id, si.who, si.at, si.text FROM search_index si JOIN threads t ON t.thread_id = si.thread_id WHERE si.search_index MATCH ? AND t.channel = ? ORDER BY si.at DESC LIMIT ?",
              )
              .all(phrase, channel, Math.max(1, limit) * 20)
          : this.db
              .prepare("SELECT event_id, thread_id, order_id, who, at, text FROM search_index WHERE search_index MATCH ? ORDER BY at DESC LIMIT ?")
              .all(phrase, Math.max(1, limit) * 20)
      ) as typeof rows;
    } catch {
      return { hits: [], short: false };
    }
    return { hits: rows.map((r) => ({ eventId: r.event_id, threadId: r.thread_id, orderId: r.order_id, who: r.who, at: Number(r.at), text: r.text })), short: false };
  }
}
