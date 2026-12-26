import { DEFAULT_CHANNEL, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
import type { SearchIndex } from "../store/search.ts";

/** The Store reads and index writes retention needs (a narrow view; services never import `store.ts`). */
export interface RetentionStore {
  search: Pick<SearchIndex, "searchIndex" | "threadsNeedingIndex" | "indexEvent" | "markSearchBackfilled">;
  threads: { all(): ThreadMeta[]; exists(threadId: string): boolean };
  threadIdOfOrder(orderId: string): string | undefined;
  readEvents(file: string): ThreadEnvelope[];
  backfillParticipants(readEvents: (file: string) => { event: unknown }[]): { completed: boolean; scanned: number };
}

export type SearchResult = { meta: ThreadMeta; hits: { orderId: string; who: string; text: string; at: number }[] };

/** What retention reads from the Daemon, each evaluated when used (#319 v9 rule 6). */
export interface RetentionDeps {
  store: RetentionStore;
  /** A Thread's current metadata: the live cache first, then the row. */
  meta(threadId: string): ThreadMeta | undefined;
  /** An Agent's address for display (its id when unknown). */
  addressOf(agentId: string): string;
  retentionDays(): number | undefined;
  /** The Daemon's prune (it owns the open-Order check and the cross-domain removal). */
  prune(days: number): void;
  /**
   * #319 v16 §3.4 (rev.4 I-A, rev.5 M-4): drop staged events older (by staging time) than
   * `min(7 d, retention)`; the Daemon counts them.
   */
  expirePending(retentionDays: number | undefined): void;
  stopped(): boolean;
  log(message: string): void;
}

/**
 * Round 92 (#319 v9 S2, split per review I1): search over questions and answers, the background
 * search/participant backfills, and the daily prune timer. Deleting a Thread stays on the Daemon,
 * which owns the open-Order check, the meta cache and the mirror marks; this service only schedules
 * it. Owns the backfill's batch timer, so `stop()` ends the chain (review M1).
 */
export class Retention {
  private readonly deps: RetentionDeps;
  private pruneTimer?: ReturnType<typeof setTimeout>;
  private pruneInterval?: ReturnType<typeof setInterval>;
  private backfillTimer?: ReturnType<typeof setTimeout>;
  /** The last search's duration, for `/api/health` metrics. */
  private lastMs = 0;

  constructor(deps: RetentionDeps) {
    this.deps = deps;
  }

  /**
   * Daily automatic pruning when `retention.days` is set, and the expiry of staged events: with the
   * prune when retention is on; on its own daily timer when it is off (#319 v16 §3.4, rev.4 I-A).
   */
  start(): void {
    const days = this.deps.retentionDays();
    const expire = () => {
      try {
        this.deps.expirePending(days || undefined);
      } catch (err) {
        this.deps.log(`pending expiry failed: ${(err as Error).message}`);
      }
    };
    if (!days) {
      this.pruneTimer = setTimeout(expire, 60_000);
      this.pruneInterval = setInterval(expire, 24 * 3600_000);
      this.pruneTimer.unref?.();
      this.pruneInterval.unref?.();
      return;
    }
    const run = () => {
      try {
        this.deps.prune(days);
      } catch (err) {
        this.deps.log(`prune failed: ${(err as Error).message}`);
      }
      expire();
    };
    this.pruneTimer = setTimeout(run, 60_000);
    this.pruneInterval = setInterval(run, 24 * 3600_000);
    this.pruneTimer.unref?.();
    this.pruneInterval.unref?.();
  }

  stop(): void {
    clearTimeout(this.pruneTimer);
    clearInterval(this.pruneInterval);
    clearTimeout(this.backfillTimer);
  }

  lastSearchMs(): number {
    return this.lastMs;
  }

  /** Plain substring search over questions and answers, newest threads first. Scans the JSONL files.
 * A scan longer than `budgetMs` returns what it found so far and marks `stats.truncated`. */
  search(
    q: string,
    limit = 20,
    opts: { budgetMs?: number; stats?: { scanned: number; elapsedMs: number; truncated: boolean }; channel?: string } = {},
  ): SearchResult[] {
    const started = performance.now();
    const channel = opts.channel;
    const fill = (scanned: number, truncated: boolean) => {
      const elapsedMs = performance.now() - started;
      this.lastMs = elapsedMs;
      if (opts.stats) Object.assign(opts.stats, { scanned, elapsedMs, truncated });
    };
    if (!Number.isFinite(limit) || limit <= 0) {
      fill(0, false);
      return [];
    }
    // #567: an ID names one Thread, whether or not a message mentions it. It comes before those that do.
    const named = this.namedThread(q.trim(), channel);
    if (named) {
      const mentions = this.searchText(q, limit, channel, opts.budgetMs, fill).filter((found) => found.meta.threadId !== named.threadId);
      return [{ meta: named, hits: [] }, ...mentions].slice(0, limit);
    }
    return this.searchText(q, limit, channel, opts.budgetMs, fill);
  }

  /** The Thread that a whole Thread or Order ID names here. */
  private namedThread(id: string, channel?: string): ThreadMeta | undefined {
    if (!/^[0-9A-HJKMNP-TV-Z]{26}$/i.test(id)) return undefined;
    const key = id.toUpperCase();
    const threadId = this.deps.store.threads.exists(key) ? key : this.deps.store.threadIdOfOrder(key);
    const meta = threadId ? this.deps.meta(threadId) : undefined;
    return meta && (!channel || (meta.channel ?? DEFAULT_CHANNEL) === channel) ? meta : undefined;
  }

  private searchText(q: string, limit: number, channel: string | undefined, budgetMs: number | undefined, fill: (scanned: number, truncated: boolean) => void): SearchResult[] {
    const started = performance.now();
    const needle = q.toLowerCase();
    const budget = budgetMs ?? 1_000;
    // Fast path: the FTS trigram index answers substring queries without touching the JSONL (#34).
    // Very short queries (below the trigram minimum) and any index failure fall back to the scan.
    if (needle.length >= 3) {
      try {
        const indexed = this.deps.store.search.searchIndex(q, limit * 5, channel);
        if (!indexed.short) {
          const byThread = new Map<string, { meta: ThreadMeta; hits: { orderId: string; who: string; text: string; at: number }[] }>();
          const seenEvents = new Set<string>();
          for (const h of indexed.hits) {
            const meta = this.deps.meta(h.threadId);
            if (!meta) continue;
            if (channel && (meta.channel ?? DEFAULT_CHANNEL) !== channel) continue;
            if (seenEvents.has(h.eventId)) continue;
            seenEvents.add(h.eventId);
            const entry = byThread.get(h.threadId) ?? { meta, hits: [] };
            const i = h.text.toLowerCase().indexOf(needle);
            const start = Math.max(0, i - 60);
            entry.hits.push({ orderId: h.orderId, who: h.who, at: h.at, text: i < 0 ? h.text.slice(0, 160) : `${start ? "…" : ""}${h.text.slice(start, i + needle.length + 100)}` });
            byThread.set(h.threadId, entry);
          }
          const out = [...byThread.values()].sort((a, b) => b.meta.createdAt - a.meta.createdAt).slice(0, limit);
          fill(byThread.size, false);
          return out;
        }
      } catch {
        // Fall through to the JSONL scan.
      }
    }
    const out: { meta: ThreadMeta; hits: { orderId: string; who: string; text: string; at: number }[] }[] = [];
    let scanned = 0;
    for (const meta of this.deps.store.threads.all()) {
      if (channel && (meta.channel ?? DEFAULT_CHANNEL) !== channel) continue;
      scanned++;
      const hits: { orderId: string; who: string; text: string; at: number }[] = [];
      for (const env of this.deps.store.readEvents(meta.file)) {
        const ev = env.event;
        const [who, text] =
          ev.type === "order.created" ? [ev.order.from.address, ev.order.body] : ev.type === "order.replied" || ev.type === "order.reported" ? [this.deps.addressOf(ev.agentId), ev.text] : [undefined, undefined];
        if (!text || !who) continue;
        const i = text.toLowerCase().indexOf(needle);
        if (i < 0) continue;
        const start = Math.max(0, i - 60);
        hits.push({ orderId: env.orderId, who, at: env.at, text: `${start ? "…" : ""}${text.slice(start, i + needle.length + 100)}` });
      }
      if (hits.length) out.push({ meta, hits });
      if (out.length >= limit) break;
      if (performance.now() - started > budget) {
        fill(scanned, true);
        return out;
      }
    }
    fill(scanned, false);
    return out;
  }

  /**
   * #255: fill the participant index for Threads written before it existed. Runs in the background
   * like the search backfill, is resumable, and uses the journal so every turn's asker counts.
   */
  backfillParticipants(): void {
    try {
      const { completed, scanned } = this.deps.store.backfillParticipants((file) => this.deps.store.readEvents(file));
      if (scanned) this.deps.log(`indexed participants for ${scanned} thread(s)${completed ? "" : " (continuing next start)"}`);
    } catch (err) {
      this.deps.log(`participant backfill failed: ${(err as Error).message}`);
    }
  }

  /**
   * Index Threads that predate search indexing and scan each existing Thread once for result reports.
   * Runs bounded batches at startup so upgrades converge without blocking the event loop.
   */
  backfillSearchIndex(): void {
    const batch = 200;
    let rounds = 0;
    const run = () => {
      this.backfillTimer = undefined;
      // Review M1: a batch scheduled before stop() must not touch the closed Store.
      if (this.deps.stopped()) return;
      let todo: ThreadMeta[];
      try {
        todo = this.deps.store.search.threadsNeedingIndex(batch);
      } catch {
        return;
      }
      if (!todo.length) return;
      const started = performance.now();
      const who = (id: string) => this.deps.addressOf(id);
      for (const m of todo) {
        try {
          for (const env of this.deps.store.readEvents(m.file)) this.deps.store.search.indexEvent(env, who);
          this.deps.store.search.markSearchBackfilled(m.threadId);
        } catch {
          // An unreadable Thread must not stop the backfill; it remains eligible on the next start.
        }
      }
      this.deps.log(`search index: backfilled ${todo.length} thread(s) in ${Math.round(performance.now() - started)}ms`);
      if (todo.length === batch && ++rounds < 20) {
        this.backfillTimer = setTimeout(run, 250);
        this.backfillTimer.unref?.();
      }
    };
    run();
  }
}
