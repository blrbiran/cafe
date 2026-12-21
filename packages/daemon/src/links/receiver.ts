import type { LogEntry, LogEpoch, LogMode, LogPriorBlock, ThreadEnvelope } from "@cafe/protocol";
import type { Peer, RpcError } from "@cafe/protocol/peer";
import type { FailureClass, RecordOutcome } from "../record-outcome.ts";
import type { Store } from "../store.ts";
import { LOG_BYTES, PAGE_ENTRIES } from "./sender.ts";

/** §4.4, §4.9: a link with work to retry (a failed or refused request) asks again after this long. */
export const RETRY_MS = 2_000;
/** §4.7: a changed position rides the next BEGIN at most this often per record. */
const WRITE_EVERY_MS = 2_000;
/**
 * §4.7 (rev.7 M8, rev.8 I-5): …or after this many applied pages, when it is also written at once if no
 * transaction comes (an initial value: a crash re-reads at most about this many pages).
 */
const WRITE_EVERY_PAGES = 16;
/** §4.7 (rev.7 M8): a change that found no transaction to ride is written on its own after this long. */
const IDLE_WRITE_MS = 5_000;
/** §4.6 (rev.2 I7): an event that fails this many times in a row (of the "other" class) is skipped. */
const POISON_AFTER = 5;
const POISON_MAX = 10_000;

/**
 * #319 v16 §2, §4.4: how far this Host has read one peer's log in one mode — in memory for every
 * `log_received` row (offline peers too, rev.8 I-4), written back from here. `gen` (memory only)
 * counts the times the position was moved back; a response carries the `gen` it was asked with.
 */
export interface LogRecord {
  readonly peer: string;
  readonly mode: LogMode;
  /** The sender's log id; null before the first page answered. */
  logId: string | null;
  /** The sender's epoch the position was last confirmed in; null: it had none (rev.7 I1). */
  epoch: LogEpoch | null;
  pos: number;
  priorCursor: string | null;
  ownOrigin: boolean;
  gen: number;
  /** Changed since the last write that committed. */
  dirty: boolean;
  /** Bumped on every change, so a write's after-commit clears `dirty` only for what it wrote. */
  version: number;
  writtenAt: number;
  pagesSinceWrite: number;
  /** §4.9 (rev.8 M-5): when a link of this record was last up (memory only; set on attach and detach). */
  lastOnlineAt?: number;
}

/**
 * How a log entry is applied (§3.5, §4.5): the link's mode; for a join's history, the joining event's
 * time (`joinAt`: the receiver's tombstone of the Thread judges the rows only when the join is not
 * later than the deletion); `history` for an orphan repair's rows (no tombstone, no orphan judgment).
 */
export interface ApplyContext {
  mode: LogMode;
  joinAt?: number;
  history?: boolean;
  /** Threads this connection repaired already: another link's repair mark does not hold them here. */
  repaired?: ReadonlySet<string>;
}

/** One direction of a Host link, seen from the receiving side (§4.1): idle → paging → live. */
export interface ReceiveLink {
  readonly peer: Peer;
  readonly record: LogRecord;
  state: "idle" | "paging" | "live";
  /** A regular `log/page` or orphan `log/prior` is in flight (at most one per link, I9). */
  inflight: boolean;
  /** A background prior may remain on the wire while normal log shipping supersedes it. */
  closedPriorPending?: true;
  /** Changing out of live invalidates closed-history evidence even if the same prefix becomes live again. */
  liveGeneration: number;
  retry?: ReturnType<typeof setTimeout>;
  /** §4.5: an orphan repair round under way (the position waits before the first orphan). */
  repair?: RepairRound;
  /** §4.5 (rev.9 m1): Threads whose history could not build them, for this connection and sender log. */
  unresolved: Set<string>;
  unresolvedLog: string | null;
  /** §4.5 (rev.9 m-a): Threads this connection finished repairing (another link's mark no longer holds them). */
  repaired: Set<string>;
  /** §4.5 (rev.9 m2): where a Thread's history stopped when a round ran out of budget, to go on from. */
  repairCursors: Map<string, string>;
  /** §4.5 (step-3 review M1): Threads this connection's repair wrote history of (and so its own mark). */
  wroteHistory: Set<string>;
  /**
   * §4.5 (step-3 review L2): Threads this connection finished repairing since its last clean page or
   * frame; an orphan in one of them right away is unresolved, not repaired again.
   */
  recentlyRepaired: Set<string>;
}

/** §4.5: one round of orphan repair — up to 8 Threads, 4 MiB of history. */
interface RepairRound {
  queue: Array<{ threadId: string; before: number }>;
  bytes: number;
  startedAt: number;
  /** Any history came, or any Thread finished, in this round (step-3 review L2: no progress waits 2 s). */
  progress: boolean;
}

/** §4.9: one incoming link in `/api/health` (`replication.links.inbound`). */
export interface LinkHealth {
  peer: string;
  mode: LogMode;
  state: "offline" | "idle" | "paging" | "live";
  pos: number;
  stalled: boolean;
  repairing?: { threads: number; sinceMs: number };
  ownOrigin: boolean;
  /** Offline only: when its link was last up (ms). */
  lastOnlineAt?: number;
}

/** §4.5: what applying a page or frame came to. */
type Applied = "ok" | "retry" | { orphans: Array<{ threadId: string; before: number }> };

/** §4.5: Threads fetched per repair round. */
export const ORPHAN_FETCH = 8;
/** §4.5 (rev.9 m2): history bytes per repair round. */
export const REPAIR_ROUND_BYTES = 4 * 1024 * 1024;
/** §4.5 (rev.9 m2): a repair running longer than this shows the link as stalled. */
const REPAIR_STALLED_MS = 60_000;
/** §4.5 (rev.9 CRIT-B): at most this many repair marks; no new repair starts past it. */
export const REPAIR_MAX = 1024;

export interface ClosedHistoryPage {
  current(): boolean;
  entries?: LogEntry[];
  problem?: string;
}

export interface LogReceiverDeps {
  store: Store;
  onLive?(peer: Peer): void;
  /** Apply one received event (`Daemon.applyReceived`): an outcome, or a throw to retry. */
  apply(env: ThreadEnvelope, peer: Peer, ctx: ApplyContext): RecordOutcome;
  /** Which class a throw from `apply` is (§3.4's table). */
  classify(error: unknown): FailureClass;
  /** A skipped event, for the health counters; `refused` names a poison event this Host does not have. */
  skipped?(code: string, refused?: { env: ThreadEnvelope; message: string; from: string; mode: LogMode }): void;
  /**
   * §4.5: whether an entry not applied yet would be an orphan (the same judgment `apply` makes, without
   * writing), to gather a page's orphan Threads after the first one.
   */
  wouldOrphan?(env: ThreadEnvelope, ctx: ApplyContext): boolean;
  /** §4.5: an orphan whose Thread its sender cannot build either went past (`replication.orphan_unresolved`). */
  unresolvedOrphan?(): void;
  log?: (message: string) => void;
  now?: () => number;
  retryMs?: number;
  requestTimeoutMs?: number;
  /** §4.7: how long a change waits for a transaction to ride before it gets its own (tests shorten it). */
  idleWriteMs?: number;
}

const keyOf = (peer: string, mode: LogMode) => `${peer}\u0000${mode}`;
const sameEpoch = (a: LogEpoch | null | undefined, b: LogEpoch | null | undefined) => (a ?? null) === (b ?? null) || (!!a && !!b && a.n === b.n && a.run === b.run);

/**
 * #319 v16 §4.4–§4.7: the receiving half of log shipping. Per link it pages from the position it
 * holds (`log/page`, one request in flight, the response applied inside `receive()` in wire order),
 * then follows `log/append` frames while each one's identity and `after` match (go-back-N: anything
 * else sends it back to paging). Entries are applied through the daemon's one apply path; the ones
 * this Host holds already are skipped by a batched key read (not remembered in `seen`).
 */
export class LogReceiver {
  private readonly deps: LogReceiverDeps;
  private readonly records = new Map<string, LogRecord>();
  private readonly links = new Map<Peer, ReceiveLink>();
  private readonly failures = new Map<string, number>();
  private readonly poisoned = new Set<string>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(deps: LogReceiverDeps) {
    this.deps = deps;
    const now = this.now();
    for (const row of deps.store.logReceived.all()) {
      this.records.set(keyOf(row.peer, row.mode), {
        peer: row.peer, mode: row.mode, logId: row.logId, epoch: row.epochN === null || row.epochRun === null ? null : { n: row.epochN, run: row.epochRun },
        pos: row.pos, priorCursor: row.priorCursor, ownOrigin: row.ownOrigin, gen: 0, dirty: false, version: 0, writtenAt: now, pagesSinceWrite: 0,
      });
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * The record of one peer in one mode, made on first use (position 0, §4.8). Its first round asks for
   * this Host's own rows too (see `reset`).
   */
  record(peer: string, mode: LogMode): LogRecord {
    const key = keyOf(peer, mode);
    let record = this.records.get(key);
    if (!record) {
      record = { peer, mode, logId: null, epoch: null, pos: 0, priorCursor: null, ownOrigin: mode !== "fromChildTls", gen: 0, dirty: false, version: 0, writtenAt: 0, pagesSinceWrite: 0 };
      this.records.set(key, record);
    }
    return record;
  }

  /** Every record, offline peers included (§4.9). */
  all(): LogRecord[] {
    return [...this.records.values()];
  }

  link(peer: Peer): ReceiveLink | undefined {
    return this.links.get(peer);
  }

  /**
   * Start receiving over `peer`: `peerKey` is its hostId on TLS, its name on plaintext (§4.1); `mode`
   * the rule its sender applies. A new connection starts idle and asks for its first page at once.
   */
  attach(peer: Peer, peerKey: string, mode: LogMode): ReceiveLink {
    this.detach(peer);
    const fresh = !this.records.has(keyOf(peerKey, mode));
    const record = this.record(peerKey, mode);
    record.lastOnlineAt = this.now();
    const link: ReceiveLink = {
      peer, record, state: "idle", inflight: false, liveGeneration: 0, unresolved: new Set(), unresolvedLog: record.logId, repaired: new Set(), repairCursors: new Map(),
      wroteHistory: new Set(), recentlyRepaired: new Set(),
    };
    this.links.set(peer, link);
    // §4.5 (rev.9 CRIT-B): a role swap made a record in a new mode: this peer's marks move to it (the
    // next row of each Thread restarts its repair; the new record is at 0, so no resume).
    if (fresh) {
      for (const other of ["fromRoot", "fromChildTls", "fromChildPlain"] as const) {
        if (other !== mode) this.deps.store.rekeyRepairs(peerKey, other, mode);
      }
    }
    // §4.5 (rev.9 supplement 2): a repair this link began and was cut off (a disconnect) goes on at
    // once — only while its record has not been moved back since the mark was written.
    const resume = this.deps.store.repairMarks().filter((m) => {
      if (m.peer !== peerKey || m.mode !== mode || record.pos <= 0) return false;
      const memo = this.markMemo.get(`${m.threadId}\u0000${keyOf(peerKey, mode)}`);
      return !!memo && memo.gen === record.gen && memo.logId === record.logId;
    });
    if (resume.length) {
      link.state = "paging";
      this.startRepair(link, resume.slice(0, ORPHAN_FETCH).map((m) => ({ threadId: m.threadId, before: record.pos + 1 })));
    } else this.toPaging(link);
    return link;
  }

  /** §4.5 (rev.9 supplement 3): no repair could start for the cap; logged once per change. */
  private atCap = false;

  /** §4.5: the `gen` and log id a record had when this run wrote a repair mark for it (memory only). */
  private readonly markMemo = new Map<string, { gen: number; logId: string | null }>();

  detach(peer: Peer): void {
    const link = this.links.get(peer);
    if (!link) return;
    link.record.lastOnlineAt = this.now();
    clearTimeout(link.retry);
    this.links.delete(peer);
  }

  /**
   * Move a position back to 0 (a `mismatch`). Memory first, `gen` up, so a response to a request sent
   * before is dropped (rev.8 I-4), and written like any change.
   *
   * Every round from 0 — a reset, a new record (a first connect, a role swap's new mode) — runs to
   * `done` with `includeOwnOrigin`, like own-origin recovery: the no-echo rule would otherwise keep
   * back this Host's own rows that lie after the first orphan of a Thread it pruned, which the repair
   * (`log/prior`, rows before the orphan) does not cover. Held rows are skipped by the batched `holds`.
   * A TLS child ignores the flag, so `fromChildTls` does not ask.
   */
  reset(record: LogRecord, logId: string | null, epoch: LogEpoch | null): void {
    record.logId = logId;
    record.epoch = epoch;
    record.pos = 0;
    record.priorCursor = null;
    if (record.mode !== "fromChildTls") record.ownOrigin = true;
    record.gen++;
    this.touch(record);
  }

  /**
   * §4.4 (rev.7 M10, rev.8 I-4/M-7): this Host lost rows a peer had read — every incoming record pages
   * again from 0 asking for this Host's own origin too (`includeOwnOrigin`), so the peers send back
   * what it lost. Memory first (offline peers too), `gen` up so answers in flight are dropped, written
   * at once in a small transaction of its own. Idempotent: a record already recovering keeps its
   * progress. `fromChildTls` is left alone (a TLS child ignores the flag).
   */
  armOwnOrigin(): number {
    const armed: LogRecord[] = [];
    for (const record of this.records.values()) {
      if (record.mode === "fromChildTls" || record.ownOrigin) continue;
      record.pos = 0;
      record.epoch = null;
      record.priorCursor = null;
      record.ownOrigin = true;
      record.gen++;
      this.touch(record);
      armed.push(record);
    }
    if (!armed.length) return 0;
    const { store } = this.deps;
    if (!store.isClosed) {
      this.flushing = true;
      try {
        store.transaction(() => { for (const record of armed) if (record.logId !== null) this.write(record); });
      } catch (error) {
        this.deps.log?.(`own-origin recovery not written yet: ${(error as Error).message}`);
        this.scheduleFlush();
      } finally {
        this.flushing = false;
      }
    }
    for (const link of this.links.values()) {
      if (!armed.includes(link.record) || !this.current(link)) continue;
      link.state = "paging";
      if (!link.inflight && !link.repair) {
        clearTimeout(link.retry);
        link.retry = undefined;
        this.request(link);
      }
    }
    return armed.length;
  }

  private touch(record: LogRecord): void {
    record.dirty = true;
    record.version++;
  }

  private current(link: ReceiveLink): boolean {
    return !this.stopped && !link.peer.isClosed && this.links.get(link.peer) === link;
  }

  private toPaging(link: ReceiveLink, delay = 0): void {
    link.state = "paging";
    if (delay) this.retryLater(link, delay);
    else this.request(link);
  }

  private retryLater(link: ReceiveLink, delay = this.deps.retryMs ?? RETRY_MS): void {
    clearTimeout(link.retry);
    link.retry = setTimeout(() => {
      link.retry = undefined;
      if (this.current(link) && link.state === "paging") this.request(link);
    }, delay);
    link.retry.unref?.();
  }

  /** One `log/page` from the position, with the identity it was last confirmed under (§4.4). */
  private request(link: ReceiveLink): void {
    if (!this.current(link) || link.inflight || link.retry) return;
    const record = link.record;
    const params = {
      mode: record.mode,
      gen: record.gen,
      after: record.pos,
      ...(record.logId !== null && record.pos > 0 ? { id: record.logId } : {}),
      ...(record.logId !== null && record.pos > 0 && record.epoch ? { epoch: record.epoch } : {}),
      ...(record.priorCursor ? { priorCursor: record.priorCursor } : {}),
      ...(record.ownOrigin ? { includeOwnOrigin: true as const } : {}),
    };
    link.inflight = true;
    link.peer.requestSync("log/page", params, (error, result) => this.onPage(link, params.gen, params.after, error, result), this.deps.requestTimeoutMs ?? 30_000);
  }

  private onPage(link: ReceiveLink, gen: number, after: number, error: RpcError | undefined, page: any): void {
    link.inflight = false;
    if (!this.current(link)) return;
    if (error) {
      // A timeout or an error answer: the position stays; ask again later (closed links are not current).
      this.deps.log?.(`log/page from ${link.record.peer} failed: ${error.message}`);
      return this.retryLater(link);
    }
    const record = link.record;
    if (page?.error === "mode_mismatch") {
      // rev.8 M-11: the two ends disagree on their roles; only a new connection settles it.
      this.deps.log?.(`log/page from ${record.peer}: the sender does not apply ${record.mode}; closing the link`);
      this.detach(link.peer);
      link.peer.close();
      return;
    }
    // rev.8 I-4: a response to a request made before the position moved (back) is not for it.
    if (page?.gen !== record.gen || page?.after !== record.pos || gen !== record.gen || after !== record.pos) {
      if (link.state === "paging") this.request(link);
      return;
    }
    if (typeof page.id !== "string" || typeof page.upTo !== "number" || !Array.isArray(page.entries)) {
      this.deps.log?.(`log/page from ${record.peer}: malformed answer`);
      return this.retryLater(link);
    }
    const epoch: LogEpoch | null = page.epoch ?? null;
    if (page.mismatch) {
      // §4.4: not a prefix of the sender's log (another database, a restored one): start over from 0,
      // after the retry delay (rev.7 I1: never a hot loop).
      this.reset(record, page.id, epoch);
      this.persist(record);
      return this.retryLater(link);
    }
    if (record.logId !== page.id) {
      // after = 0 (always compatible): this is the log the position now reads. Another log than the one
      // read before is a round from 0 like a reset: asked again with this Host's own rows (`reset`).
      const another = record.logId !== null && !record.ownOrigin && record.mode !== "fromChildTls";
      record.logId = page.id;
      if (another) record.ownOrigin = true;
      this.touch(record);
      if (another) return this.request(link);
    }
    if (link.unresolvedLog !== record.logId) {
      // rev.9 m1: what could not be built from one sender log says nothing about another.
      link.unresolved.clear();
      link.unresolvedLog = record.logId;
    }
    if (!sameEpoch(record.epoch, epoch)) {
      record.epoch = epoch;
      this.touch(record);
    }
    const applied = this.applyEntries(link, page.entries as LogEntry[], page.upTo, Array.isArray(page.prior) ? page.prior : []);
    // §4.5 (rev.3 M5): the cursor of a history cut before its join moves with the position it belongs to.
    const cursor = applied === "ok" && typeof page.priorCursor === "string" ? page.priorCursor : applied === "ok" ? null : record.priorCursor;
    if (cursor !== record.priorCursor) {
      record.priorCursor = cursor;
      this.touch(record);
    }
    record.pagesSinceWrite++;
    if (applied === "ok" && page.done && record.ownOrigin) {
      // §4.4 (rev.7 M10): the round that asked for this Host's own origin is through; cleared with the
      // position it reached, in the same write.
      record.ownOrigin = false;
      this.touch(record);
    }
    this.persist(record);
    if (applied === "retry") return this.retryLater(link);
    if (applied !== "ok") return this.startRepair(link, applied.orphans);
    link.recentlyRepaired.clear();
    if (page.done) {
      link.liveGeneration++;
      link.state = "live";
      this.deps.onLive?.(link.peer);
      return;
    }
    // §4.4 (rev.7 I6): the next page after this one is applied, yielding the main thread in between.
    setImmediate(() => {
      if (this.current(link) && link.state === "paging") this.request(link);
    });
  }

  /**
   * `log/append` (§4.3, §4.6). Only a live link applies a frame, and only one that continues its
   * position under the identity it holds; a duplicate is ignored; anything else — a gap, another
   * epoch or log, `catchup` — sends the link to paging from its position. Paging drops frames: the
   * page that follows covers them.
   */
  handleAppend(peer: Peer, frame: any): void {
    const link = this.links.get(peer);
    if (!link || !this.current(link) || link.state !== "live") return;
    const record = link.record;
    if (frame?.catchup === true) return this.toPaging(link);
    if (frame?.id !== record.logId || !sameEpoch(frame?.epoch, record.epoch)) return this.toPaging(link);
    if (typeof frame.upTo !== "number" || typeof frame.after !== "number") return this.toPaging(link);
    if (frame.upTo <= record.pos) return;
    if (frame.after !== record.pos) return this.toPaging(link);
    const applied = this.applyEntries(link, Array.isArray(frame.entries) ? frame.entries : [], frame.upTo, Array.isArray(frame.prior) ? frame.prior : []);
    this.persist(record);
    if (applied === "ok") return void link.recentlyRepaired.clear();
    link.state = "paging";
    if (applied === "retry") this.retryLater(link);
    else this.startRepair(link, applied.orphans);
  }

  /** Read one fixed prefix below a live uplink's position without applying it or changing the cursor. */
  readClosedHistory(peer: Peer, threadId: string): Promise<ClosedHistoryPage | undefined> {
    const link = this.links.get(peer);
    if (!link || !this.current(link) || link.state !== "live" || link.closedPriorPending || !peer.hostIdentity) return Promise.resolve(undefined);
    const record = link.record;
    const { logId, gen, epoch, pos } = record;
    const liveGeneration = link.liveGeneration;
    if (!logId || record.mode !== "fromRoot" || !Number.isSafeInteger(pos + 1) || pos < 0) return Promise.resolve(undefined);
    const current = () => this.current(link) && link.state === "live" && link.liveGeneration === liveGeneration &&
      record.logId === logId && record.gen === gen && sameEpoch(record.epoch, epoch);
    if (pos === 0) return Promise.resolve({ current, problem: "Root has no available history for the Thread" });
    link.closedPriorPending = true;
    return new Promise((resolve) => {
      peer.requestSync("log/prior", { mode: record.mode, gen, id: logId, ...(epoch ? { epoch } : {}), threadId, before: pos + 1 }, (error, res) => {
        link.closedPriorPending = undefined;
        if (!current() || error || res?.mismatch) return resolve(undefined);
        if (res?.gen !== gen || res.threadId !== threadId || !Array.isArray(res.entries)) {
          return resolve({ current, problem: "Root returned invalid history evidence" });
        }
        if (res.done !== true || res.entries.length > PAGE_ENTRIES || Buffer.byteLength(JSON.stringify(res.entries)) > LOG_BYTES) {
          return resolve({ current, problem: "Root history exceeds one repair page" });
        }
        if (res.none || !res.entries.length) return resolve({ current, problem: "Root has no available history for the Thread" });
        let last = 0;
        for (const entry of res.entries as LogEntry[]) {
          if (!entry?.env || entry.env.threadId !== threadId || !Number.isSafeInteger(entry.pos) || entry.pos <= last || entry.pos > pos ||
              typeof entry.originHost !== "string" || (entry.originSeq !== null && (!Number.isSafeInteger(entry.originSeq) || entry.originSeq <= 0))) {
            return resolve({ current, problem: "Root returned invalid history positions" });
          }
          last = entry.pos;
        }
        resolve({ current, entries: res.entries as LogEntry[] });
      }, this.deps.requestTimeoutMs ?? 30_000);
    });
  }

  /**
   * §4.5: a repair round. The position waits before the first orphan while each orphan Thread's
   * history below it is fetched (`log/prior`, every origin) and applied, one Thread after the other;
   * then the page is asked again from the held position, where those rows are no longer orphans.
   */
  private startRepair(link: ReceiveLink, orphans: Array<{ threadId: string; before: number }>): void {
    link.state = "paging";
    link.repair = { queue: orphans.slice(0, ORPHAN_FETCH), bytes: 0, startedAt: this.now(), progress: false };
    this.nextRepair(link);
  }

  /**
   * The round is over (done, out of budget, or failed): page again from the held position — after the
   * retry delay when it failed or made no progress (step-3 review L2: never a hot loop).
   */
  private endRepair(link: ReceiveLink, retry: boolean): void {
    const progress = link.repair?.progress ?? false;
    link.repair = undefined;
    if (!this.current(link)) return;
    link.state = "paging";
    if (retry || !progress) return this.retryLater(link);
    setImmediate(() => {
      if (this.current(link) && link.state === "paging" && !link.repair) this.request(link);
    });
  }

  private nextRepair(link: ReceiveLink): void {
    const round = link.repair;
    if (!round || !this.current(link)) return;
    const item = round.queue[0];
    if (!item || round.bytes > REPAIR_ROUND_BYTES) return this.endRepair(link, false);
    const { store } = this.deps;
    if (!store.repairMarked(item.threadId) && store.repairCount >= REPAIR_MAX) {
      // rev.9 supplement 3: at the cap no repair starts; the orphan keeps the position (health shows it).
      // Said once when the cap is reached, not on every retry (step-3 review L2).
      if (!this.atCap) this.deps.log?.(`orphan repair of ${item.threadId} from ${link.record.peer} waits: ${REPAIR_MAX} repairs under way`);
      this.atCap = true;
      return this.endRepair(link, true);
    }
    if (this.atCap) this.deps.log?.("orphan repairs start again: below the repair cap");
    this.atCap = false;
    const record = link.record;
    const cursor = link.repairCursors.get(item.threadId);
    const params = {
      mode: record.mode, gen: record.gen, id: record.logId, ...(record.epoch ? { epoch: record.epoch } : {}),
      threadId: item.threadId, before: item.before, ...(cursor ? { cursor } : {}),
    };
    link.inflight = true;
    link.peer.requestSync("log/prior", params, (error, result) => this.onPrior(link, params.gen, item, error, result), this.deps.requestTimeoutMs ?? 30_000);
  }

  private onPrior(link: ReceiveLink, gen: number, item: { threadId: string; before: number }, error: RpcError | undefined, res: any): void {
    link.inflight = false;
    if (!this.current(link) || link.repair?.queue[0] !== item) return;
    const record = link.record;
    if (error) {
      this.deps.log?.(`log/prior from ${record.peer} failed: ${error.message}`);
      return this.endRepair(link, true);
    }
    if (res?.error === "mode_mismatch") {
      this.detach(link.peer);
      link.peer.close();
      return;
    }
    // rev.8 I-4: an answer for a position that moved since, or about another Thread, is not applied.
    if (res?.gen !== record.gen || gen !== record.gen || res?.threadId !== item.threadId || !Array.isArray(res?.entries)) return this.endRepair(link, true);
    // Another log than the position reads: the page will say so (mismatch) and reset it.
    if (res.mismatch) return this.endRepair(link, false);
    const round = link.repair!;
    const { store } = this.deps;
    const entries = res.entries as LogEntry[];
    round.bytes += Buffer.byteLength(JSON.stringify(entries));
    const ids = entries.map((e) => e?.env?.eventId).filter((id): id is string => typeof id === "string");
    const held = ids.length ? store.logScan.held(ids) : new Set<string>();
    const ctx = this.ctx(link, { history: true });
    // One unit (rev.9 CRIT-B): the block's events share the open group with the mark (written with
    // the first block, so a crash after the creation commits leaves the Thread marked) or, with the
    // last block, the deletion of every mark of the Thread.
    // A last block that fails halfway must leave the mark too, so every block with rows writes it.
    if (entries.length) {
      store.group(() => store.markRepair(item.threadId, record.peer, record.mode, this.now()));
      this.markMemo.set(`${item.threadId}\u0000${keyOf(record.peer, record.mode)}`, { gen: record.gen, logId: record.logId });
      link.wroteHistory.add(item.threadId);
      round.progress = true;
    }
    for (const entry of entries) {
      if (!entry?.env || typeof entry.env.eventId !== "string" || held.has(entry.env.eventId)) continue;
      if (this.applyOne(link, entry, ctx) === "retry") return this.endRepair(link, true);
    }
    if (!res.done) {
      if (typeof res.cursor === "string") link.repairCursors.set(item.threadId, res.cursor);
      if (round.bytes > REPAIR_ROUND_BYTES) return this.endRepair(link, false);
      return this.nextRepair(link);
    }
    // rev.9 quick-check CRIT: an empty `done` below position 1 proves nothing, unless the sender says
    // it holds no row of the Thread there (`none`).
    // Step-3 review M1: only a link that wrote history (and so its own mark) and got to `done` drops
    // every mark of the Thread (rev.9 final MINOR); one whose sender had nothing drops its own mark
    // only, so another link's repair under way keeps its mark.
    const wrote = link.wroteHistory.delete(item.threadId);
    if (wrote || item.before > 1 || res.none === true) {
      store.group(() => (wrote ? store.finishRepair(item.threadId) : store.finishOwnRepair(item.threadId, record.peer, record.mode)));
      this.markMemo.delete(`${item.threadId}\u0000${keyOf(record.peer, record.mode)}`);
      link.repaired.add(item.threadId);
      link.recentlyRepaired.add(item.threadId);
      round.progress = true;
    }
    link.repairCursors.delete(item.threadId);
    // rev.9 m1: still no Thread after its whole history: a true orphan, passed for this connection.
    if (!store.threads.exists(item.threadId)) link.unresolved.add(item.threadId);
    round.queue.shift();
    this.nextRepair(link);
  }

  /**
   * §4.9 (rev.8 M-5, rev.9 m2): every incoming record, offline peers too — state, position, whether a
   * retry holds it (`stalled`: a failed or refused request waiting for its retry, or a repair longer
   * than 60 s), the repair under way and whether an own-origin round runs. An offline record says when
   * its link was last up in this run (`lastOnlineAt`; the daemon fills in older ones).
   */
  health(): Array<LinkHealth> {
    const online = new Map<LogRecord, ReceiveLink>();
    for (const link of this.links.values()) online.set(link.record, link);
    return this.all().map((record) => {
      const link = online.get(record);
      const repairing = link && this.repairing(link);
      return {
        peer: record.peer, mode: record.mode, state: link?.state ?? "offline", pos: record.pos,
        stalled: !!link && (!!link.retry || (repairing?.sinceMs ?? 0) > REPAIR_STALLED_MS),
        ...(repairing ? { repairing } : {}),
        ownOrigin: record.ownOrigin,
        ...(!link && record.lastOnlineAt !== undefined ? { lastOnlineAt: record.lastOnlineAt } : {}),
      };
    });
  }

  /** §4.9 (rev.9 m2): the repair a link is in, if any. */
  repairing(link: ReceiveLink): { threads: number; sinceMs: number } | undefined {
    return link.repair ? { threads: link.repair.queue.length, sinceMs: this.now() - link.repair.startedAt } : undefined;
  }

  /**
   * §4.6: apply entries in order, the position following each one (`pos`), and `upTo` at the end. Held
   * events are found by one batched read and skipped. A retryable failure stops at the entry before
   * it (false); an event of the "other" class failing five times in a row is skipped as poison.
   */
  private applyEntries(link: ReceiveLink, entries: LogEntry[], upTo: number, prior: readonly LogPriorBlock[] = []): Applied {
    const record = link.record;
    const ids: string[] = [];
    for (const block of prior) for (const e of Array.isArray(block?.entries) ? block.entries : []) if (typeof e?.env?.eventId === "string") ids.push(e.env.eventId);
    for (const e of entries) if (typeof e?.env?.eventId === "string") ids.push(e.env.eventId);
    const held = ids.length ? this.deps.store.logScan.held(ids) : new Set<string>();
    const valid = (entry: LogEntry | undefined): entry is LogEntry => !!entry?.env && typeof entry.env.eventId === "string";
    // §4.5: a join's history first. Its rows lie before the join, mostly below the position, so they
    // move nothing; any retryable failure — or an orphan, whose Thread is repaired first — leaves the
    // position at `after` and the whole page or frame comes again (rev.2 I7), the rows applied then held.
    for (const block of prior) {
      if (typeof block?.threadId !== "string" || !Array.isArray(block.entries)) continue;
      const ctx = this.ctx(link, { joinAt: typeof block.joinAt === "number" ? block.joinAt : 0 });
      for (const entry of block.entries) {
        if (!valid(entry) || held.has(entry.env.eventId)) continue;
        const result = this.applyOne(link, entry, ctx);
        if (result === "retry") return "retry";
        if (result === "orphan") return { orphans: [{ threadId: entry.env.threadId, before: entry.pos }] };
      }
    }
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (typeof entry?.pos !== "number" || entry.pos <= record.pos) continue;
      if (!valid(entry) || held.has(entry.env.eventId)) {
        record.pos = entry.pos;
        continue;
      }
      const result = this.applyOne(link, entry, this.ctx(link));
      if (result === "retry") return "retry";
      if (result === "orphan") {
        // rev.8 (M-8): nothing after the first orphan is applied, not even another Thread's rows, so
        // the orphan's history lands before them; they come again, held ones skipped.
        this.touch(record);
        return { orphans: this.orphansFrom(link, entries, i, held) };
      }
      record.pos = entry.pos;
    }
    if (upTo > record.pos) record.pos = upTo;
    this.touch(record);
    return "ok";
  }

  private ctx(link: ReceiveLink, extra: Partial<ApplyContext> = {}): ApplyContext {
    return { mode: link.record.mode, repaired: link.repaired, ...extra };
  }

  /**
   * §4.5 step 3: the distinct orphan Threads from the first orphan on (at most 8), each with the
   * position of its first orphan row as `before`.
   */
  private orphansFrom(link: ReceiveLink, entries: readonly LogEntry[], first: number, held: ReadonlySet<string>): Array<{ threadId: string; before: number }> {
    const out = new Map<string, number>([[entries[first]!.env.threadId, entries[first]!.pos]]);
    const ctx = this.ctx(link);
    for (let i = first + 1; i < entries.length && out.size < ORPHAN_FETCH; i++) {
      const env = entries[i]?.env;
      if (!env || typeof env.eventId !== "string" || held.has(env.eventId) || out.has(env.threadId) || link.unresolved.has(env.threadId) || link.recentlyRepaired.has(env.threadId)) continue;
      if (this.deps.wouldOrphan?.(env, ctx)) out.set(env.threadId, entries[i]!.pos);
    }
    return [...out].map(([threadId, before]) => ({ threadId, before }));
  }

  /**
   * Apply one entry (§4.6): `done` when it came to an outcome or was skipped as poison, `retry` when a
   * retryable failure stops the link before it. An event of the "other" class failing five times in a
   * row is skipped as poison (by eventId, rev.2 I7).
   */
  private applyOne(link: ReceiveLink, entry: LogEntry, ctx: ApplyContext): "done" | "retry" | "orphan" {
    const record = link.record;
    const env = entry.env;
    if (this.poisoned.has(env.eventId)) {
      this.deps.skipped?.("poison");
      return "done";
    }
    // §4.3 (rev.2 MINOR 8): the entry's origin and position are the sender's columns.
    if (env.originHost === undefined && typeof entry.originHost === "string") env.originHost = entry.originHost;
    if (env.originSeq === undefined && typeof entry.originSeq === "number") env.originSeq = entry.originSeq;
    try {
      const outcome = this.deps.apply(env, link.peer, ctx);
      this.failures.delete(env.eventId);
      if (outcome.kind !== "orphan") return "done";
      // rev.9 m1: a Thread its sender could not build either goes past for the rest of the connection;
      // so does one still an orphan right after its repair finished (step-3 review L2: no repair loop).
      if (link.recentlyRepaired.has(env.threadId)) link.unresolved.add(env.threadId);
      if (!link.unresolved.has(env.threadId)) return "orphan";
      this.deps.skipped?.("orphan");
      this.deps.unresolvedOrphan?.();
      return "done";
    } catch (error) {
      const failure = this.deps.classify(error);
      if (failure.kind === "retry" && failure.poison) {
        const count = (this.failures.get(env.eventId) ?? 0) + 1;
        if (count >= POISON_AFTER) {
          this.failures.delete(env.eventId);
          if (this.poisoned.size >= POISON_MAX) this.poisoned.clear();
          this.poisoned.add(env.eventId);
          const message = `failed ${count} times (${failure.reason}: ${String((error as Error)?.message ?? error).slice(0, 200)}); skipped as poison`;
          this.deps.skipped?.("poison", { env, message, from: record.peer, mode: record.mode });
          this.deps.log?.(`event ${env.eventId} from ${record.peer} ${message}`);
          this.touch(record);
          return "done";
        }
        if (this.failures.size >= POISON_MAX) this.failures.clear();
        this.failures.set(env.eventId, count);
      }
      this.touch(record);
      this.deps.log?.(`event ${env.eventId} from ${record.peer} not applied (${failure.kind === "retry" ? failure.reason : failure.code}); the link retries from it`);
      return "retry";
    }
  }

  /**
   * §4.7: the Store's begin hook. Right after the next outermost BEGIN, every changed record last
   * written ≥ 2 s ago (or 16 pages ago) is written as a statement of that transaction. Safe: at an
   * outermost BEGIN no transaction is open, so every event the position covers is committed or was
   * never to be written (rev.7 M8: `dirty` clears only when this transaction commits).
   */
  onBegin(force = false): void {
    const now = this.now();
    for (const record of this.records.values()) {
      if (!record.dirty || record.logId === null) continue;
      if (!force && now - record.writtenAt < WRITE_EVERY_MS && record.pagesSinceWrite < WRITE_EVERY_PAGES) continue;
      this.write(record);
    }
  }

  private write(record: LogRecord): void {
    const { store } = this.deps;
    const version = record.version;
    store.logReceived.put({
      peer: record.peer, logId: record.logId!, mode: record.mode, epochN: record.epoch?.n ?? null, epochRun: record.epoch?.run ?? null,
      pos: record.pos, priorCursor: record.priorCursor, ownOrigin: record.ownOrigin,
    });
    store.afterCommit(() => {
      record.writtenAt = this.now();
      record.pagesSinceWrite = 0;
      if (record.version === version) record.dirty = false;
    });
  }

  /**
   * §4.7 (rev.7 M8 3.): a change waits for the next BEGIN (`onBegin`). With no transaction to ride —
   * a bootstrap of held rows, position-only frames — a record 16 pages behind is written at once in a
   * transaction of its own, and anything still changed 5 s later likewise.
   */
  private persist(record: LogRecord, force = false): void {
    if (!record.dirty || record.logId === null) return;
    if (force || record.pagesSinceWrite >= WRITE_EVERY_PAGES) return this.flush(force);
    this.scheduleFlush();
  }

  /** Write every due record now (every changed one when `force`), riding the open group if there is one. */
  private flush(force: boolean): void {
    const { store } = this.deps;
    if (store.isClosed) return;
    this.flushing = true;
    try {
      store.transaction(() => this.onBegin(force));
    } catch (error) {
      this.deps.log?.(`log positions not written: ${(error as Error).message}`);
      this.scheduleFlush();
    } finally {
      this.flushing = false;
    }
  }

  /** Set while a flush's own write runs: the BEGIN it opens has nothing to add. */
  private flushing = false;

  /** The Store's begin hook as the daemon installs it. */
  readonly beginHook = (): void => {
    if (!this.flushing) this.onBegin();
  };

  private scheduleFlush(): void {
    if (this.flushTimer || this.stopped) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      if ([...this.records.values()].some((r) => r.dirty && r.logId !== null)) this.flush(true);
    }, this.deps.idleWriteMs ?? IDLE_WRITE_MS);
    this.flushTimer.unref?.();
  }

  /** The daemon stops: no more requests; every changed position is written. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    for (const link of this.links.values()) clearTimeout(link.retry);
    this.links.clear();
    if ([...this.records.values()].some((r) => r.dirty && r.logId !== null)) this.flush(true);
  }
}
