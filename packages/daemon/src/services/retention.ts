import { DEFAULT_CHANNEL, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";

/** The Store reads and index writes retention needs (a narrow view; services never import `store.ts`). */
export interface RetentionStore {
  searchIndex(q: string, limit: number, channel?: string): { hits: { eventId: string; threadId: string; orderId: string; who: string; at: number; text: string }[]; short: boolean };
  threads: { all(): ThreadMeta[] };
  readEvents(file: string): ThreadEnvelope[];
  threadsNeedingIndex(limit: number): ThreadMeta[];
  indexEvent(env: ThreadEnvelope, who: (agentId: string) => string): void;
  markSearchBackfilled(threadId: string): void;
  backfillParticipants(readEvents: (file: string) => { event: unknown }[]): { completed: boolean; scanned: number };
}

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

  /** Daily automatic pruning when `retention.days` is set. */
  start(): void {
    const days = this.deps.retentionDays();
    if (!days) return;
    const run = () => {
      try {
        this.deps.prune(days);
      } catch (err) {
        this.deps.log(`prune failed: ${(err as Error).message}`);
      }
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
  ): { meta: ThreadMeta; hits: { orderId: string; who: string; text: string; at: number }[] }[] {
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
    const needle = q.toLowerCase();
    const budget = opts.budgetMs ?? 1_000;
    // Fast path: the FTS trigram index answers substring queries without touching the JSONL (#34).
    // Very short queries (below the trigram minimum) and any index failure fall back to the scan.
    if (needle.length >= 3) {
      try {
        const indexed = this.deps.store.searchIndex(q, limit * 5, channel);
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
   * Index Threads that predate search indexing and scan each existing Thread once for result reports.
   * Runs bounded batches at startup so upgrades converge without blocking the event loop.
   */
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

  backfillSearchIndex(): void {
    const batch = 200;
    let rounds = 0;
    const run = () => {
      this.backfillTimer = undefined;
      // Review M1: a batch scheduled before stop() must not touch the closed Store.
      if (this.deps.stopped()) return;
      let todo: ThreadMeta[];
      try {
        todo = this.deps.store.threadsNeedingIndex(batch);
      } catch {
        return;
      }
      if (!todo.length) return;
      const started = performance.now();
      const who = (id: string) => this.deps.addressOf(id);
      for (const m of todo) {
        try {
          for (const env of this.deps.store.readEvents(m.file)) this.deps.store.indexEvent(env, who);
          this.deps.store.markSearchBackfilled(m.threadId);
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
