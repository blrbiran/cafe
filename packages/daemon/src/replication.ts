import type { ThreadEnvelope } from "@cafe/protocol";
import type { Store } from "./store.ts";
import type { RecordOutcome } from "./record-outcome.ts";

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
   * checks as for a pushed event. #319 v16 §3.4: returns the outcome; throws only a retryable failure.
   */
  apply(env: ThreadEnvelope, from?: unknown): RecordOutcome;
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
  /** Entries `rejectedWhileAbsent` keeps (rev.6 I-1); dropping one costs one more pull, no event. */
  static readonly ABSENT_MAX = 10_000;
  /**
   * #319 v16 §4.6 (rev.6 I-1): per `thread|origin`, the highest position a pull moved past while the
   * Thread did not exist here (every event of such a page is rejected or staged). Positions are not
   * written for an absent Thread, so this is what stops the next pull, and the Root's comparison,
   * from fetching the same judged history again in this run. Cleared when the Thread exists.
   */
  private readonly rejectedWhileAbsent = new Map<string, number>();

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
    // Round 97: report the positions *reached* — rows held or consumed and legitimately skipped (the
    // cursor) — not only rows. A position this Host skipped otherwise read as "the peer is ahead" on
    // every exchange and was pulled again and again (found by measuring writes per Order).
    const threads = ids
      .map((threadId) => {
        const reached = new Map((origins.get(threadId) ?? []).map((o) => [o.originHost, o.maxSeq]));
        for (const { originHost, seq } of store.replication.reachedOf(threadId)) reached.set(originHost, Math.max(reached.get(originHost) ?? 0, seq));
        return { threadId, origins: [...reached].map(([originHost, maxSeq]) => ({ originHost, maxSeq })) };
      })
      .filter((t) => t.origins.length);
    if (!threads.length) return { confirmed: [], events: 0 };
    const { ahead } = await ask({ threads });
    if (!ahead?.length) return { confirmed: [], events: 0 };
    return this.pullThreads(ahead, this.deps.fetch, excludeOrigin);
  }

  /** Pull every Thread the store says holds an origin this Host is behind on (drops a lost push). */
  async pullLagged(fetch: PageFetcher = this.deps.fetch, excludeOrigin?: string, source: PullSource = {}, persistentOnly = false): Promise<{ confirmed: string[]; events: number }> {
    const lag = persistentOnly ? this.persistentLag() : this.deps.store.replication.lag();
    const threads = [...new Set(lag.map(({ threadId }) => threadId))];
    const origins = this.deps.store.replication.originsOfMany(threads);
    return this.pullThreads(threads.map((threadId) => ({ threadId, origins: origins.get(threadId) ?? [] })), fetch, excludeOrigin, source);
  }

  /** The lag rows seen on the previous call of `persistentLag`, by `thread|origin`. */
  private lastLag = new Set<string>();

  /**
   * Round 97: the lag that was already there on the previous retry tick. Under live traffic most gaps
   * are transient — a later position arrived a few milliseconds before an earlier one over another
   * path — and pulling them only to receive them again by push cost a pull, cursor writes and a commit
   * per gap (measured: ~1 per cross-Host Order). A gap that survives a tick is a real one (a lost
   * push) and is pulled on the next tick.
   */
  persistentLag(): Array<{ threadId: string; originHost: string; behind: number }> {
    const lag = this.deps.store.replication.lag();
    const key = (l: { threadId: string; originHost: string }) => `${l.threadId}|${l.originHost}`;
    const persistent = lag.filter((l) => this.lastLag.has(key(l)));
    this.lastLag = new Set(lag.map(key));
    return persistent;
  }

  /** rev.6 I-1: the positions pulls moved past for a Thread that is absent here (empty once it exists). */
  absentReached(threadId: string): Map<string, number> {
    const out = new Map<string, number>();
    if (!this.rejectedWhileAbsent.size) return out;
    for (const [key, seq] of this.rejectedWhileAbsent) {
      const bar = key.lastIndexOf("|");
      if (key.slice(0, bar) === threadId) out.set(key.slice(bar + 1), seq);
    }
    return out;
  }

  private forgetAbsent(threadId: string): void {
    if (!this.rejectedWhileAbsent.size) return;
    for (const key of [...this.rejectedWhileAbsent.keys()]) if (key.slice(0, key.lastIndexOf("|")) === threadId) this.rejectedWhileAbsent.delete(key);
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
    // rev.6 I-1: an absent Thread starts past what an earlier pull of this run already judged.
    if (store.threads.exists(threadId)) this.forgetAbsent(threadId);
    else for (const [originHost, seq] of this.absentReached(threadId)) if (seq > (applied.get(originHost) ?? 0)) applied.set(originHost, seq);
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
        const seq = applied.get(originHost) ?? 0;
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
      /** rev.6 I-2: per origin, the lowest position refused because the Thread did not exist yet. */
      const orphanAt = new Map<string, number>();
      const heldThisPage: Array<[string, number]> = [];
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
        // positions reached, not events to apply again. #319 v16 §3.4 (N22): the apply path itself
        // consumes a held event with one key read (no write, no publication), before anything else.
        const outcome = this.deps.apply(env, source.from);
        processed++;
        const seq = env.originSeq ?? 0;
        if (seq > 0) advanced.set(origin, Math.max(advanced.get(origin) ?? 0, seq));
        if (outcome.kind === "rejected" && (outcome.code === "orphan" || outcome.code === "orphan_expired") && seq > 0) {
          orphanAt.set(origin, Math.min(orphanAt.get(origin) ?? seq, seq));
        }
        heldThisPage.push([origin, seq]);
      }
      // #319 v16 §4.6 (rev.4 C1): positions are written only for a Thread that exists here — for an
      // absent one `advance` would invent a position row (and bring back what a tombstone removed).
      const exists = store.threads.exists(threadId);
      if (exists) {
        this.forgetAbsent(threadId);
        // rev.6 I-2: an orphan of this page ordered before the creation that then built the Thread
        // is not moved past: its origin stops just below it and is fetched again next round.
        for (const [originHost, first] of orphanAt) {
          if ((advanced.get(originHost) ?? 0) >= first) advanced.set(originHost, first - 1);
          done.delete(originHost);
        }
        if (advanced.size) store.transaction(() => { for (const [originHost, seq] of advanced) store.replication.advance(threadId, originHost, seq); });
      } else {
        for (const [originHost, seq] of advanced) {
          const key = `${threadId}|${originHost}`;
          if (seq <= (this.rejectedWhileAbsent.get(key) ?? 0)) continue;
          this.rejectedWhileAbsent.delete(key);
          this.rejectedWhileAbsent.set(key, seq);
          if (this.rejectedWhileAbsent.size > Replication.ABSENT_MAX) this.rejectedWhileAbsent.delete(this.rejectedWhileAbsent.keys().next().value!);
        }
      }
      for (const [originHost, seq] of heldThisPage) {
        // An event past its origin's cap was not consumed: it does not count as held (rev.6 I-2).
        const cap = exists ? orphanAt.get(originHost) : undefined;
        if (cap !== undefined && seq >= cap) continue;
        held.set(originHost, Math.max(held.get(originHost) ?? 0, seq));
      }
      // The next page starts after what this page consumed: without this a gap wider than one page
      // re-asked for the same first page until the peer reported done, which it never did. Always,
      // even for an absent Thread (rev.6 I-1): only the written position depends on the Thread.
      for (const [originHost, seq] of advanced) if (seq > (applied.get(originHost) ?? 0)) applied.set(originHost, seq);
    }
    let complete = true;
    const present = store.threads.exists(threadId);
    for (const originHost of origins) {
      const position = store.replication.position(threadId, originHost);
      const reached = Math.max(position, held.get(originHost) ?? 0);
      if ((reported.get(originHost) ?? 0) > reached) complete = false;
      // Round 97 (v13 D1, review #2): the peer served everything it holds after our position and has
      // nothing beyond what we hold. A hole it could not fill is not fillable from this link; settle
      // it so the retry loop goes idle instead of asking again every 2 s.
      const max = held.get(originHost) ?? 0;
      if (present && done.has(originHost) && (reported.get(originHost) ?? 0) <= max && position < max) {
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
