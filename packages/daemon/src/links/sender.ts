import { LogPageParams, LogPriorParams, type LogMode } from "@cafe/protocol";
import type { Peer, SyncReply } from "@cafe/protocol/peer";
import type { JournalRow, LogIdentity, Store } from "../store.ts";
import type { RelevanceEntry } from "../store/thread-hosts.ts";

/** §4.4: a page carries at most this many entries. */
export const PAGE_ENTRIES = 500;
/** §4.4, §4.3 (R9): a page's entries, and a frame's, stay within this many bytes of JSON. */
export const LOG_BYTES = 1024 * 1024;
/** §4.4 (rev.8 I-5): a page scans for at most this long on the sender's main thread. */
export const PAGE_SCAN_MS = 5;
/** §4.4: the clock is read once per this many scanned rows. */
const CLOCK_EVERY = 64;
/**
 * §4.3 (rev.7 I5, rev.8 I-5): a live receiver whose position trails the last commit by more than this
 * many rowids gets a frame with no entries that only moves its position. An initial value, to be
 * checked against the rows a 5 ms page actually scans (step 6's delivery report).
 */
export const N_POS = 1000;

/** One direction of a Host link, seen from the sending side (§4.1): `catchup`, or `live(sentUpTo)`. */
export interface SendLink {
  readonly peer: Peer;
  /** The relevance rule this Host applies on the link. */
  readonly mode: LogMode;
  /** The receiving Host's two keys (name and hostId; the name twice when it has no hostId). */
  readonly peerKeys: readonly [string, string];
  state: "catchup" | "live";
  /** The last rowid queued to the peer (`live` only). */
  sentUpTo: number;
  /** The `after` of the peer's latest page request: the position it confirmed (§4.9). */
  confirmed?: number;
}

export interface LogSenderDeps {
  store: Store;
  /** This Host's two keys: its name and its hostId (the name twice before it has one). */
  selfKeys(): readonly [string, string];
  /** The page budget's clock (ms); tests inject one that advances per read (§4.4, N39). */
  now?: () => number;
  /** Read the clock once per this many rows (default 64; a test reads it every row). */
  clockEvery?: number;
  /** §4.4 (rev.7 M10): a peer has read rows this log lost — arm own-origin recovery (`LogReceiver.armOwnOrigin`). */
  onLostRows?: (reason: string) => void;
  log?: (message: string) => void;
}

/** A page's answer before it is encoded. */
export interface PageScan {
  entries: string[];
  /** Encoded `{ threadId, joinAt, entries }` blocks: history of Threads joined in this range (§4.5). */
  prior?: string[];
  /** Where a cut `prior` stops, or the request's cursor while its join is still ahead (§4.5). */
  priorCursor?: string;
  upTo: number;
  done: boolean;
}

/**
 * §4.5: a priorCursor — the `seq` of the last history row sent of a Thread whose join is still ahead
 * of the receiver's position. Opaque to the receiver.
 */
export const encodePriorCursor = (threadId: string, seq: number) => `${seq}:${threadId}`;
export function decodePriorCursor(cursor: string | undefined): { threadId: string; seq: number } | undefined {
  if (!cursor) return undefined;
  const at = cursor.indexOf(":");
  const seq = Number(cursor.slice(0, at));
  return at > 0 && Number.isInteger(seq) && seq >= 0 ? { threadId: cursor.slice(at + 1), seq } : undefined;
}

/** §4.4: the stale positions remembered as having armed own-origin recovery (oldest dropped first). */
const ARMED_MAX = 10_000;

/** §4.3 (rev.7 M6): the history a commit hook reads for one peer before it sends the peer to paging. */
export const PRIOR_HOOK_BUDGET = 64 * 1024;

const encodeEntry = (pos: number, origin: string, originSeq: number | null, json: string) =>
  `{"pos":${pos},"originHost":${JSON.stringify(origin)},"originSeq":${originSeq ?? "null"},"env":${json}}`;
const encodeBlock = (threadId: string, joinAt: number, entries: readonly string[]) =>
  `{"threadId":${JSON.stringify(threadId)},"joinAt":${joinAt},"entries":[${entries.join(",")}]}`;

/**
 * #319 v16 §4.2–§4.4: the sending half of log shipping. A receiver pages through this Host's `events`
 * in rowid order (`log/page`, answered synchronously from committed rows); once a page reaches the
 * end the link is `live` and every later commit's relevant rows follow as one `log/append` frame,
 * queued behind the group's other frames (`Peer.enqueueAfterCommit`). Nothing here is durable: the
 * receiver holds the position, and a new connection starts in `catchup`.
 */
export class LogSender {
  private readonly deps: LogSenderDeps;
  private readonly links = new Map<Peer, SendLink>();
  /** Page requests that arrived before their link was attached (a plaintext uplink's hello race). */
  private readonly early = new Map<Peer, Array<() => void>>();
  /** §4.4: the stale positions that already armed own-origin recovery in this run. */
  private readonly armedBy = new Set<string>();

  constructor(deps: LogSenderDeps) {
    this.deps = deps;
  }

  /** Start sending over `peer` (a new connection starts in `catchup`, I10). */
  attach(peer: Peer, mode: LogMode, peerKeys: readonly [string, string]): SendLink {
    const link: SendLink = { peer, mode, peerKeys, state: "catchup", sentUpTo: 0 };
    this.links.set(peer, link);
    const early = this.early.get(peer);
    this.early.delete(peer);
    for (const run of early ?? []) run();
    return link;
  }

  detach(peer: Peer): void {
    this.links.delete(peer);
    this.early.delete(peer);
  }

  link(peer: Peer): SendLink | undefined {
    return this.links.get(peer);
  }

  /** Every attached link (health, tests). */
  all(): SendLink[] {
    return [...this.links.values()];
  }

  /**
   * §4.9 (rev.7 I4, rev.8 M-5): the outbound links — mode, state, what the peer confirmed, and
   * `behind`: the log the peer has not confirmed, estimated from rowids (0 when live: every committed
   * relevant row is queued, N6; unknown before its first request).
   */
  health(): Array<{ peer: string; mode: LogMode; state: "catchup" | "live"; sentUpTo?: number; confirmed?: number; behind: number | null }> {
    return this.all().map((link) => ({
      peer: link.peerKeys[1], mode: link.mode, state: link.state,
      ...(link.state === "live" ? { sentUpTo: link.sentUpTo } : {}),
      ...(link.confirmed !== undefined ? { confirmed: link.confirmed } : {}),
      behind: link.state === "live" ? 0 : link.confirmed === undefined ? null : this.behind(link.confirmed),
    }));
  }

  /** Rowids handed out after `after`: the rest of its epoch, then each later epoch's (rollback holes count). */
  private behind(after: number): number {
    const store = this.deps.store;
    const size = store.logEpochSize;
    const current = store.logIdentity().epoch?.n ?? 0;
    let k = Math.floor(after / size);
    let total = Math.max(0, (store.handedOutHi(k) ?? after) - after);
    for (k++; k <= current; k++) {
      const hi = store.handedOutHi(k);
      if (hi !== undefined) total += hi - k * size + 1;
    }
    return total;
  }

  /**
   * `log/page` (§4.4), registered with `Peer.handleSync`. Answers from committed rows only: inside an
   * open transaction it waits a turn (and checks again). The link goes to `catchup` on the request and
   * to `live` in the same synchronous step as the final page's reply, so a frame of a later commit
   * can only follow that reply on the wire.
   */
  handlePage(peer: Peer, raw: unknown, reply: SyncReply): void {
    if (peer.isClosed) return;
    const link = this.links.get(peer);
    if (!link) {
      const queue = this.early.get(peer) ?? [];
      if (queue.length >= 4) return reply.error("not_ready", "the link is not ready yet");
      queue.push(() => this.handlePage(peer, raw, reply));
      this.early.set(peer, queue);
      return;
    }
    if (this.deps.store.inTransaction) {
      setImmediate(() => {
        if (this.links.get(peer) === link) this.handlePage(peer, raw, reply);
      });
      return;
    }
    const parsed = LogPageParams.safeParse(raw);
    if (!parsed.success) return reply.error("bad_request", "invalid log/page request");
    const params = parsed.data;
    link.state = "catchup";
    link.confirmed = params.after;
    if (params.mode !== link.mode) return reply({ gen: params.gen, error: "mode_mismatch" });
    const identity = this.deps.store.logIdentity();
    const head = `{"gen":${params.gen},"id":${JSON.stringify(identity.id)}${identity.epoch ? `,"epoch":${JSON.stringify(identity.epoch)}` : ""},"after":${params.after}`;
    const compatible = this.compatible(identity, params);
    const lost = this.lostRows(identity, params, compatible);
    if (!compatible) reply.raw(`${head},"mismatch":true,"upTo":${params.after},"entries":[],"done":false}`);
    else {
      const page = this.scan(link, params.after, params.includeOwnOrigin === true, params.priorCursor);
      if (page.done) {
        link.state = "live";
        link.sentUpTo = page.upTo;
      }
      const prior = page.prior?.length ? `,"prior":[${page.prior.join(",")}]` : "";
      const cursor = page.priorCursor ? `,"priorCursor":${JSON.stringify(page.priorCursor)}` : "";
      reply.raw(`${head},"upTo":${page.upTo},"entries":[${page.entries.join(",")}]${prior}${cursor},"done":${page.done}}`);
    }
    // §4.4 (rev.7 M10): answered as usual; this Host then asks its peers for its own rows back. A peer
    // whose position stays stale (nothing new to move it yet) proves it once per run, not on every
    // reconnect: one recovery per loss.
    const proof = `${link.peerKeys[0]}\u0000${params.id}\u0000${params.after}`;
    if (lost && !this.armedBy.has(proof)) {
      this.deps.log?.(`${link.peer.meta.host ?? "a Host"} has read rows of this log that this Host no longer has (${lost}); asking peers for this Host's own rows`);
      try {
        this.deps.onLostRows?.(lost);
        // Remembered only once the recovery is armed (step-3 review L3): a failure lets the next request try again.
        if (this.armedBy.size >= ARMED_MAX) this.armedBy.delete(this.armedBy.values().next().value!);
        this.armedBy.add(proof);
      } catch (error) {
        this.deps.log?.(`own-origin recovery not armed: ${(error as Error).message}`);
      }
    }
  }

  /**
   * §4.4 (rev.7 M10, rev.8 I-6/M-7): whether a request proves the peer saw rows this log no longer has.
   * 1. another log id, not one this Host retired by renumbering (its database was replaced);
   * 2. this id, but the epoch is not in this log's history (restored from a backup);
   * 3. this id and epoch, but the position is past the highest rowid its epoch handed out (a lost
   *    WAL tail, or a backup taken mid-epoch). Position 0 proves nothing.
   */
  private lostRows(identity: LogIdentity, params: LogPageParams, compatible: boolean): string | undefined {
    if (params.after === 0 || params.id === undefined) return undefined;
    if (params.id !== identity.id) {
      const retired = this.deps.store.getKv<string[]>("retiredLogIds") ?? [];
      return retired.includes(params.id) ? undefined : "another log id";
    }
    if (!compatible) return params.epoch ? "an epoch this log no longer has" : undefined;
    const store = this.deps.store;
    // `handedOutHi` falls back to the epoch's highest row; an epoch with none known proves nothing
    // (step-3 review L3).
    const hi = store.handedOutHi(Math.floor(params.after / store.logEpochSize));
    return hi !== undefined && params.after > hi ? "a position past what its epoch handed out" : undefined;
  }

  /**
   * `log/prior` (§4.5, rev.8), registered with `Peer.handleSync`: a piece of an orphan Thread's history
   * — every row below `before` in `seq` order, whatever its origin (I-2: the receiver may have pruned
   * its own). Reads committed rows only and leaves the sending state alone. On `fromRoot` only a Thread
   * the receiver takes part in is handed out; an empty answer always says `none` (rev.9 final MINOR).
   */
  handlePrior(peer: Peer, raw: unknown, reply: SyncReply): void {
    if (peer.isClosed) return;
    const link = this.links.get(peer);
    if (!link) return reply.error("not_ready", "the link is not ready yet");
    if (this.deps.store.inTransaction) {
      setImmediate(() => {
        if (this.links.get(peer) === link) this.handlePrior(peer, raw, reply);
      });
      return;
    }
    const parsed = LogPriorParams.safeParse(raw);
    if (!parsed.success) return reply.error("bad_request", "invalid log/prior request");
    const params = parsed.data;
    if (params.mode !== link.mode) return reply({ gen: params.gen, error: "mode_mismatch" });
    const head = `{"gen":${params.gen},"threadId":${JSON.stringify(params.threadId)}`;
    const none = `${head},"entries":[],"done":true,"none":true}`;
    if (params.id !== this.deps.store.logIdentity().id) return reply.raw(`${head},"entries":[],"done":false,"mismatch":true}`);
    // rev.9 I-2: a TLS child's Root cannot take another origin's rows from it; nothing to hand out.
    if (link.mode === "fromChildTls") return reply.raw(none);
    if (link.mode === "fromRoot" && this.deps.store.logScan.sinceOf(params.threadId, link.peerKeys) === null) return reply.raw(none);
    const afterSeq = decodePriorCursor(params.cursor)?.seq ?? 0;
    const rows: string[] = [];
    let bytes = 0;
    let lastSeq = afterSeq;
    let done = true;
    for (const row of this.deps.store.logScan.threadRows(params.threadId, params.before, afterSeq)) {
      const size = Buffer.byteLength(row.json);
      if (rows.length && bytes + size > LOG_BYTES) {
        done = false;
        break;
      }
      bytes += size;
      rows.push(encodeEntry(row.rowid, row.origin, row.originSeq, row.json));
      lastSeq = row.seq;
    }
    if (!rows.length) return reply.raw(none);
    reply.raw(`${head},"entries":[${rows.join(",")}],"cursor":${JSON.stringify(encodePriorCursor(params.threadId, lastSeq))},"done":${done}}`);
  }

  /**
   * §4.4 (rev.3 S2-C1, rev.7 I1): whether the receiver's position is a prefix of this log. Position 0
   * always is. Otherwise the id must be this log's, and the epoch it saw must still be in this log's
   * history with the same `run`; a receiver that saw no epoch read only rows from before any epoch
   * (below the first epoch's base).
   */
  compatible(identity: LogIdentity, params: Pick<LogPageParams, "id" | "epoch" | "after">): boolean {
    if (params.after === 0) return true;
    if (params.id !== identity.id) return false;
    if (params.epoch) return this.deps.store.epochRun(params.epoch.n) === params.epoch.run;
    return params.after < this.deps.store.logEpochSize;
  }

  /**
   * §4.4 (rev.7 I5/I7, rev.8 I-1/I-5, rev.9 IMP-1): one page after `after` — one statement, read until
   * 500 entries, the time budget, or the end. `upTo` is the last rowid scanned (filtered rows count; no
   * entries still moves the position), or the last entry's when the byte budget cut the page.
   */
  scan(link: SendLink, after: number, includeOwn: boolean, priorCursor?: string): PageScan {
    return link.mode === "fromRoot" ? this.scanFromRoot(link, after, includeOwn, priorCursor) : this.scanFromChild(link, after, includeOwn);
  }

  private budget(): () => boolean {
    const now = this.deps.now ?? (() => performance.now());
    const every = this.deps.clockEvery ?? CLOCK_EVERY;
    const started = now();
    let rows = 0;
    return () => ++rows % every === 0 && now() - started >= PAGE_SCAN_MS;
  }

  /**
   * `fromRoot` (rev.8 I-5, rev.9 IMP-1): scan metadata, deciding relevance by the Thread's `since` for
   * this peer (probed once per Thread per page); a row whose rowid is that `since` is a join, whose
   * history (§4.5, `prior`) goes before it. Then read the relevant rows' JSON and the joins' history
   * under one byte budget: an entry that does not fit cuts the page after the last one that did; a
   * history that does not fit is sent in part (at least one row) and cuts the page before its join,
   * with a cursor the next request carries.
   */
  private scanFromRoot(link: SendLink, after: number, includeOwn: boolean, priorCursor?: string): PageScan {
    const scan = this.deps.store.logScan;
    const keys = new Set(link.peerKeys);
    // rev.8 I-5: `since` per Thread, for this page only (never the commit path's LRU).
    const since = new Map<string, number | null>();
    type Item = { join: false; rowid: number; origin: string; originSeq: number | null } | { join: true; threadId: string; joinAt: number; rowid: number; before: number };
    const items: Item[] = [];
    let relevant = 0;
    const spent = this.budget();
    let upTo = after;
    let done = true;
    for (const row of scan.scanMeta(after)) {
      const previous = upTo;
      upTo = row.rowid;
      let from = since.get(row.threadId);
      if (from === undefined) since.set(row.threadId, (from = scan.sinceOf(row.threadId, link.peerKeys)));
      if (from === row.rowid) items.push({ join: true, threadId: row.threadId, joinAt: row.at, rowid: row.rowid, before: previous });
      if (from !== null && from <= row.rowid && (includeOwn || !keys.has(row.origin))) {
        items.push({ join: false, rowid: row.rowid, origin: row.origin, originSeq: row.originSeq });
        if (++relevant >= PAGE_ENTRIES) {
          done = false;
          break;
        }
      }
      if (spent()) {
        done = false;
        break;
      }
    }
    // §4.5: a cursor from the previous page names a Thread whose history was cut before its join.
    const cursor = decodePriorCursor(priorCursor);
    const json = scan.jsonOf(items.flatMap((item) => (item.join ? [] : [item.rowid])));
    const entries: string[] = [];
    const prior: string[] = [];
    const exclude: readonly [string, string] | undefined = includeOwn ? undefined : link.peerKeys;
    let bytes = 0;
    let safe = after;
    let reachedCursor = false;
    // Joins whose history went whole, with what the page held before each (to cut back to it).
    const sentJoins: Array<{ threadId: string; seq: number; rowid: number; before: number; entries: number; prior: number }> = [];
    for (const item of items) {
      if (!item.join) {
        const body = json.get(item.rowid);
        if (body === undefined) continue;
        const size = Buffer.byteLength(body);
        if ((entries.length || prior.length) && bytes + size > LOG_BYTES) {
          // A history sent whole for a join this cut stops before is not sent again: the page ends
          // before the first such join, its history kept, with a cursor past it — one cursor is always
          // enough (step-3 review L1); the entries and histories after that join come with the next page.
          const first = sentJoins.find((j) => j.rowid > safe);
          if (first) {
            entries.length = first.entries;
            prior.length = first.prior;
            return { entries, prior, upTo: first.before, done: false, priorCursor: encodePriorCursor(first.threadId, first.seq) };
          }
          return { entries, prior, upTo: safe, done: false, ...this.keepCursor(cursor, reachedCursor, link, safe) };
        }
        bytes += size;
        entries.push(encodeEntry(item.rowid, item.origin, item.originSeq, body));
        safe = item.rowid;
        continue;
      }
      const fromSeq = cursor?.threadId === item.threadId ? cursor.seq : 0;
      if (cursor?.threadId === item.threadId) reachedCursor = true;
      const rows: string[] = [];
      let lastSeq = fromSeq;
      let cut = false;
      for (const row of scan.threadRows(item.threadId, item.rowid, fromSeq, exclude)) {
        const size = Buffer.byteLength(row.json);
        if (rows.length && bytes + size > LOG_BYTES) {
          cut = true;
          break;
        }
        bytes += size;
        rows.push(encodeEntry(row.rowid, row.origin, row.originSeq, row.json));
        lastSeq = row.seq;
      }
      const held = { entries: entries.length, prior: prior.length + (rows.length ? 1 : 0) };
      if (rows.length) prior.push(encodeBlock(item.threadId, item.joinAt, rows));
      // rev.8 I-6: a cut history ends the page at the last real rowid scanned before the join.
      if (cut) return { entries, prior, upTo: item.before, priorCursor: encodePriorCursor(item.threadId, lastSeq), done: false };
      if (rows.length) sentJoins.push({ threadId: item.threadId, seq: lastSeq, rowid: item.rowid, before: item.before, ...held });
    }
    return { entries, prior, upTo, done, ...this.keepCursor(cursor, reachedCursor, link, upTo) };
  }

  /**
   * §4.5: a request's cursor whose join this page did not reach goes back with the answer, so the
   * history already sent is not sent again — unless that Thread no longer joins ahead of the position
   * (deleted, say): then the cursor is dropped.
   */
  private keepCursor(cursor: { threadId: string; seq: number } | undefined, reached: boolean, link: SendLink, upTo: number): { priorCursor?: string } {
    if (!cursor || reached) return {};
    const since = this.deps.store.logScan.sinceOf(cursor.threadId, link.peerKeys);
    return since !== null && since > upTo ? { priorCursor: encodePriorCursor(cursor.threadId, cursor.seq) } : {};
  }

  private scanFromChild(link: SendLink, after: number, includeOwn: boolean): PageScan {
    const scan = this.deps.store.logScan;
    // rev.7 M1: a TLS child ships only rows of its own hostId and ignores `includeOwnOrigin` (§4.2).
    const rows = link.mode === "fromChildTls" ? scan.scanOwnOrigin(after, this.deps.selfKeys()[1]) : scan.scanOtherOrigin(after, link.peerKeys, includeOwn);
    const entries: string[] = [];
    const spent = this.budget();
    let bytes = 0;
    let upTo = after;
    let done = true;
    for (const row of rows) {
      if (row.json !== null) {
        if (entries.length && bytes + Buffer.byteLength(row.json) > LOG_BYTES) {
          done = false;
          break;
        }
        bytes += Buffer.byteLength(row.json);
        entries.push(encodeEntry(row.rowid, row.origin, row.originSeq, row.json));
      }
      upTo = row.rowid;
      if (entries.length >= PAGE_ENTRIES || spent()) {
        done = false;
        break;
      }
    }
    return { entries, upTo, done };
  }

  /**
   * §4.3: the commit hook's part (`Store.onCommitted`, after the relevance cache took this commit's
   * entries). Every `live` link gets the commit's relevant rows as one frame (split past 1 MiB), or a
   * position-only frame when it would trail by more than `N_POS`; a link with neither gets nothing and
   * its position stays. A failure sends the link back to paging (§3.2 N28).
   */
  onCommitted(journal: readonly JournalRow[], relevance: readonly RelevanceEntry[]): void {
    if (!journal.length || !this.links.size) return;
    let identity: LogIdentity | undefined;
    for (const link of this.links.values()) {
      if (link.state !== "live" || link.peer.isClosed) continue;
      try {
        identity ??= this.deps.store.logIdentity();
        this.frame(link, journal, relevance, identity);
      } catch (error) {
        this.deps.log?.(`log frame to ${link.peer.meta.host ?? "a Host"} failed, back to paging: ${(error as Error).message}`);
        this.toCatchup(link);
      }
    }
  }

  /** §3.2 (N28): the commit hook failed — every live link goes back to paging from its position. */
  hookFailed(): void {
    for (const link of this.links.values()) if (link.state === "live") this.toCatchup(link);
  }

  private toCatchup(link: SendLink): void {
    link.state = "catchup";
    try {
      const identity = this.deps.store.logIdentity();
      link.peer.enqueueAfterCommit(`{"method":"log/append","params":{"id":${JSON.stringify(identity.id)},"epoch":${JSON.stringify(identity.epoch ?? { n: 0, run: "-" })},"catchup":true}}`);
    } catch {
      link.peer.close();
    }
  }

  private frame(link: SendLink, journal: readonly JournalRow[], relevance: readonly RelevanceEntry[], identity: LogIdentity): void {
    // §4.3: a frame always names its epoch (events were inserted, so one is open). Without one this is
    // a wiring fault: the caller sends the link back to paging.
    if (!identity.epoch) throw new Error("a log frame without an open epoch");
    const last = journal[journal.length - 1]!.rowid;
    const pick = this.selector(link, relevance);
    const chunks: string[][] = [[]];
    const ends: number[] = [];
    let bytes = 0;
    for (const row of journal) {
      if (!pick(row)) continue;
      let chunk = chunks[chunks.length - 1]!;
      if (chunk.length && bytes + Buffer.byteLength(row.json) > LOG_BYTES) {
        chunks.push((chunk = []));
        bytes = 0;
      }
      bytes += Buffer.byteLength(row.json);
      chunk.push(encodeEntry(row.rowid, row.originHost, row.originSeq, row.json));
      ends[chunks.length - 1] = row.rowid;
    }
    // §4.5: a Host this commit made relevant gets the Thread's history before its `since` with the
    // frame. Read row by row on the main thread, at most 64 KiB per commit and peer (rev.7 M6); past
    // that the peer pages instead, and the page carries the history in pieces.
    const prior: string[] = [];
    if (link.mode === "fromRoot") {
      const keys = new Set(link.peerKeys);
      const joins = new Map<string, number>();
      for (const entry of relevance) {
        if (entry.kind === "add" && keys.has(entry.host)) joins.set(entry.threadId, Math.min(joins.get(entry.threadId) ?? entry.since, entry.since));
      }
      let read = 0;
      for (const [threadId, since] of joins) {
        const rows: string[] = [];
        for (const row of this.deps.store.logScan.threadRows(threadId, since, 0, link.peerKeys)) {
          read += Buffer.byteLength(row.json);
          if (read > PRIOR_HOOK_BUDGET) break;
          rows.push(encodeEntry(row.rowid, row.origin, row.originSeq, row.json));
        }
        if (read > PRIOR_HOOK_BUDGET) return this.toCatchup(link);
        if (rows.length) prior.push(encodeBlock(threadId, journal.find((r) => r.rowid === since)?.at ?? 0, rows));
      }
    }
    const epochSize = this.deps.store.logEpochSize;
    if (!chunks[0]!.length && !prior.length) {
      // rev.7 I5: nothing for this peer — only a long stretch (or a new epoch) moves its position.
      if (last - link.sentUpTo <= N_POS && Math.floor(last / epochSize) === Math.floor(link.sentUpTo / epochSize)) return;
      chunks[0] = [];
    }
    ends[chunks.length - 1] = last;
    const head = `{"method":"log/append","params":{"id":${JSON.stringify(identity.id)},"epoch":${JSON.stringify(identity.epoch)}`;
    for (let i = 0; i < chunks.length; i++) {
      const upTo = ends[i]!;
      const history = i === 0 && prior.length ? `,"prior":[${prior.join(",")}]` : "";
      link.peer.enqueueAfterCommit(`${head},"after":${link.sentUpTo},"upTo":${upTo},"entries":[${chunks[i]!.join(",")}]${history}}}`);
      link.sentUpTo = upTo;
    }
  }

  /** §4.2: the relevance rule of a link for this commit's rows (the same rule as the page's). */
  private selector(link: SendLink, relevance: readonly RelevanceEntry[]): (row: JournalRow) => boolean {
    const keys = new Set(link.peerKeys);
    if (link.mode === "fromChildTls") {
      const self = this.deps.selfKeys()[1];
      return (row) => row.originHost === self;
    }
    // A plaintext child also ships rows of other origins it holds (R2), but not the ones the Root sent
    // it: those the Root holds already (the page cannot tell them apart; `holds` skips them there).
    if (link.mode === "fromChildPlain") return (row) => !keys.has(row.originHost) && row.via !== link.peer;
    // fromRoot (rev.8 CRIT-1, M-1): a Host this commit made relevant counts from its `since`; otherwise
    // the cache (one table read on a miss, now that the COMMIT is done) says whether it already was.
    const from = new Map<string, number | null>();
    const threshold = (threadId: string): number | null => {
      let found = from.get(threadId);
      if (found !== undefined) return found;
      found = null;
      for (const entry of relevance) {
        if (entry.kind === "add" && entry.threadId === threadId && keys.has(entry.host)) found = found === null ? entry.since : Math.min(found, entry.since);
      }
      if (found === null) {
        const hosts = this.deps.store.threadHosts.hostsOf(threadId);
        if (hosts.has(link.peerKeys[0]) || hosts.has(link.peerKeys[1])) found = 0;
      }
      from.set(threadId, found);
      return found;
    };
    return (row) => {
      // Not back to the child a row came from (its own upload over a plaintext link, say).
      if (keys.has(row.originHost) || row.via === link.peer) return false;
      const since = threshold(row.threadId);
      return since !== null && since <= row.rowid;
    };
  }
}
