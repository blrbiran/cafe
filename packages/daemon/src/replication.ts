import type { ThreadEnvelope } from "@cafe/protocol";
import type { Store } from "./store.ts";

/**
 * Round 89 (#319 v6 P2.2): replication by position, replacing the time-window guess.
 *
 * The old path guessed a window start (disconnect time minus a ten-minute skew) and sent
 * "everything after it", letting the receiver deduplicate by event id. That could miss events and
 * could not prove it had not. Here each side compares what it holds per `(thread, origin)` with
 * what the peer reports and asks for exactly the gap.
 *
 * Comparison uses both: the rows a Host holds (a live push writes rows without a cursor) and its
 * cursor (an event it consumed and legitimately skipped has no row). Positions reached are the
 * higher of the two, and that is what "caught up" is measured against.
 */

export type PageFetcher = (args: { threadId: string; originHost: string; seq: number; limit: number }) => Promise<{
  events: ThreadEnvelope[];
  done: boolean;
  origins?: Array<{ originHost: string; maxSeq: number }>;
}>;

export interface ReplicationDeps {
  store: Store;
  /** One page of events from `originHost` after `seq`; throws when the peer cannot answer. */
  fetch: PageFetcher;
  /**
   * Apply one received envelope. Idempotent on `eventId`; never renumbers the origin. Round 97 (v13
   * review #5/#8): `from` is the link the page came over, so the receiver applies the same source
   * checks as for a pushed event.
   */
  apply(env: ThreadEnvelope, from?: unknown): void;
  log(message: string): void;
}

export interface PeerThread {
  threadId: string;
  origins: Array<{ originHost: string; maxSeq: number }>;
}

interface PullResult {
  processed: number;
  /** Every origin we asked for reached the peer's reported maximum. */
  complete: boolean;
}

export class Replication {
  /** Events per request: a long outage must not become one frame. */
  static readonly PAGE = 500;

  readonly deps: ReplicationDeps;

  constructor(deps: ReplicationDeps) {
    this.deps = deps;
  }

  /**
   * Pull the gap for each Thread the peer names, one origin at a time.
   *
   * `excludeOrigin` is the caller's own Host: it already holds those events, and asking for them
   * back only produces idempotent skips. A Thread the peer does not know (or we do not) is skipped
   * rather than failing the whole catch-up — the two sides legitimately hold different Threads.
   */
  async pullThreads(items: PeerThread[], fetch: PageFetcher, excludeOrigin?: string, source: PullSource = {}): Promise<{ confirmed: string[]; events: number }> {
    const confirmed: string[] = [];
    let events = 0;
    for (const item of items) {
      try {
        const result = await this.pullThread(item.threadId, fetch, excludeOrigin, item.origins, source);
        events += result.processed;
        if (result.complete) confirmed.push(item.threadId);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "not_found") continue; // the peer has no such Thread: nothing to replicate
        this.deps.log(`replication of ${item.threadId} failed: ${(err as Error).message}`);
        return { confirmed, events };
      }
    }
    return { confirmed, events };
  }

  /**
   * Ask the peer which Threads it holds beyond the positions reported here, then pull them.
   *
   * The local store cannot answer this alone: when a live push is lost, nothing local records that
   * the peer has more. Only the peer can say. The set sent is bounded — open Threads plus the most
   * recently active — because a reply for every Thread ever written is unbounded work.
   */
  async askAhead(
    ask: (args: { threads: Array<{ threadId: string; origins: Array<{ originHost: string; maxSeq: number }> }> }) => Promise<{ ahead: PeerThread[] }>,
    excludeOrigin?: string,
    /** Round 97 (v13 D1): compare only these Threads (a retry tick's touched set); default: the recent set. */
    only?: readonly string[],
  ): Promise<{ confirmed: string[]; events: number }> {
    const store = this.deps.store;
    const ids = only ? [...only] : store.replication.recentThreads(500);
    const origins = store.replication.originsOfMany(ids);
    const threads = ids
      .map((threadId) => ({ threadId, origins: origins.get(threadId) ?? [] }))
      .filter((t) => t.origins.length);
    if (!threads.length) return { confirmed: [], events: 0 };
    const { ahead } = await ask({ threads });
    if (!ahead?.length) return { confirmed: [], events: 0 };
    return this.pullThreads(ahead, this.deps.fetch, excludeOrigin);
  }

  /** Pull every Thread the store says holds an origin this Host is behind on (drops a lost push). */
  async pullLagged(fetch: PageFetcher = this.deps.fetch, excludeOrigin?: string, source: PullSource = {}): Promise<{ confirmed: string[]; events: number }> {
    const threads = [...new Set(this.deps.store.replication.lag().map(({ threadId }) => threadId))];
    const origins = this.deps.store.replication.originsOfMany(threads);
    return this.pullThreads(threads.map((threadId) => ({ threadId, origins: origins.get(threadId) ?? [] })), fetch, excludeOrigin, source);
  }

  /**
   * Pull one Thread, comparing what we hold with what the peer reported.
   *
   * Pages from different origins are **merged by event time** before applying: each origin has its
   * own sequence, so draining one origin fully would apply a later `order.failed` before the
   * `order.created` that gives it a Thread, and a recipient's reply after the owner's close. A
   * k-way merge is the closest a receiver can get to the senders' real order, and it is what the
   * old append-ordered journal gave for free.
   *
   * The cursor advances for every envelope consumed, whether or not it became a row: an event the
   * receiver legitimately skips still occupies a position, and leaving the cursor behind it would
   * retry forever. Completion is therefore "the cursor reached the peer's maximum".
   */
  private async pullThread(threadId: string, fetch: PageFetcher, excludeOrigin?: string, peerOrigins?: Array<{ originHost: string; maxSeq: number }>, source: PullSource = {}): Promise<PullResult> {
    const store = this.deps.store;
    const held = new Map(store.replication.originsOf(threadId).map(({ originHost, maxSeq }) => [originHost, maxSeq]));
    const applied = store.replication.appliedOf(threadId);
    const reported = new Map((peerOrigins ?? []).map(({ originHost, maxSeq }) => [originHost, maxSeq]));
    // `excludeOrigin` filters the *held* set only: an origin the peer explicitly reports may be a
    // row we have never seen, even on a Host whose name matches ours in a test topology.
    // Round 97 (v13 review #5): a Root pulling from a child asks only for that child's own origin.
    const origins = [...new Set([...held.keys(), ...(peerOrigins ?? []).map((o) => o.originHost)])]
      .filter((origin) => origin !== excludeOrigin || (peerOrigins ?? []).some((o) => o.originHost === origin))
      .filter((origin) => !source.onlyOrigins || source.onlyOrigins.has(origin));
    const done = new Set<string>();
    let processed = 0;
    for (;;) {
      const active = origins.filter((origin) => !done.has(origin));
      if (!active.length) break;
      // One page per origin, then merge by time. A page that comes back empty retires its origin.
      const pages = await Promise.all(active.map(async (originHost) => {
        // Round 97 (v13 D1, review #1): start after the position held without a gap, not after the
        // highest row held — a hole below the maximum (a skipped push, an Order joined late) is what
        // this pull exists to fill.
        const seq = Math.max(store.replication.cursor(threadId, originHost), applied.get(originHost) ?? 0);
        const page = await fetch({ threadId, originHost, seq, limit: Replication.PAGE });
        for (const report of page.origins ?? []) if (report.maxSeq > (reported.get(report.originHost) ?? 0)) reported.set(report.originHost, report.maxSeq);
        return { originHost, page };
      }));
      const merged = pages
        .flatMap(({ originHost, page }) => page.events.map((env) => ({ env, originHost })))
        .sort((a, b) => a.env.at - b.env.at || (a.env.eventId < b.env.eventId ? -1 : a.env.eventId > b.env.eventId ? 1 : 0));
      for (const { page, originHost } of pages) if (!page.events.length || page.done) done.add(originHost);
      if (!merged.length) break;
      const advanced = new Map<string, number>();
      for (const { env, originHost } of merged) {
        const origin = env.originHost ?? originHost;
        if (source.onlyOrigins && !source.onlyOrigins.has(origin)) {
          // Round 97 (v13 D3): each origin's events are pulled from that origin only; a page that
          // carries another origin's event is not evidence of it.
          this.deps.log(`replication of ${threadId}: dropped an event of origin ${origin} served by another Host`);
          done.add(originHost);
          continue;
        }
        // Round 97: a pull that fills a hole starts below rows this Host already holds. Those are
        // positions reached, not events to apply again: the in-memory duplicate set is empty after a
        // restart, and a held row stored in another Host's encoding would be an "event ID conflict"
        // that aborts the whole pull (found by the multi-Host stress).
        if (!store.replication.holds(env.eventId)) this.deps.apply(env, source.from);
        processed++;
        if ((env.originSeq ?? 0) > 0) advanced.set(origin, Math.max(advanced.get(origin) ?? 0, env.originSeq!));
        held.set(origin, Math.max(held.get(origin) ?? 0, env.originSeq ?? 0));
      }
      for (const [originHost, seq] of advanced) store.replication.advance(threadId, originHost, seq);
    }
    let complete = true;
    for (const originHost of origins) {
      const reached = Math.max(store.replication.cursor(threadId, originHost), held.get(originHost) ?? 0);
      if ((reported.get(originHost) ?? 0) > reached) complete = false;
      // Round 97 (v13 D1, review #2): the peer served everything it holds after our position and has
      // nothing beyond what we hold. A hole it could not fill is not fillable from this link; settle
      // it so the retry loop goes idle instead of asking again every 2 s.
      const max = held.get(originHost) ?? 0;
      if (done.has(originHost) && (reported.get(originHost) ?? 0) <= max && store.replication.cursor(threadId, originHost) < max) {
        store.replication.advance(threadId, originHost, max);
      }
    }
    return { processed, complete };
  }
}

/** Round 97 (v13 D3): where a pull's pages come from, for the receiver's source checks. */
export interface PullSource {
  /** The link the pages arrive over; passed to `apply`. */
  from?: unknown;
  /** Only these origins are asked for and applied (a Root pulls each child's own events from it). */
  onlyOrigins?: ReadonlySet<string>;
}
