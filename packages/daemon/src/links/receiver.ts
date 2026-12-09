import type { LogEntry, LogEpoch, LogMode, LogPriorBlock, ThreadEnvelope } from "@cafe/protocol";
import type { Peer, RpcError } from "@cafe/protocol/peer";
import type { FailureClass, RecordOutcome } from "../record-outcome.ts";
import type { Store } from "../store.ts";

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
  /** A `log/page` is in flight (at most one per link, I9). */
  inflight: boolean;
  retry?: ReturnType<typeof setTimeout>;
}

export interface LogReceiverDeps {
  store: Store;
  /** Apply one received event (`Daemon.applyReceived`): an outcome, or a throw to retry. */
  apply(env: ThreadEnvelope, peer: Peer, ctx: ApplyContext): RecordOutcome;
  /** Which class a throw from `apply` is (§3.4's table). */
  classify(error: unknown): FailureClass;
  /** A skipped poison event, for the health counters. */
  skipped?(code: string): void;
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

  /** The record of one peer in one mode, made on first use (position 0, §4.8). */
  record(peer: string, mode: LogMode): LogRecord {
    const key = keyOf(peer, mode);
    let record = this.records.get(key);
    if (!record) {
      record = { peer, mode, logId: null, epoch: null, pos: 0, priorCursor: null, ownOrigin: false, gen: 0, dirty: false, version: 0, writtenAt: 0, pagesSinceWrite: 0 };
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
    const link: ReceiveLink = { peer, record: this.record(peerKey, mode), state: "idle", inflight: false };
    this.links.set(peer, link);
    this.toPaging(link);
    return link;
  }

  detach(peer: Peer): void {
    const link = this.links.get(peer);
    if (!link) return;
    clearTimeout(link.retry);
    this.links.delete(peer);
  }

  /**
   * Move a position back to 0 (a `mismatch`; step 3's own-origin recovery). Memory first, `gen` up,
   * so a response to a request sent before is dropped (rev.8 I-4), and written like any change.
   */
  reset(record: LogRecord, logId: string | null, epoch: LogEpoch | null): void {
    record.logId = logId;
    record.epoch = epoch;
    record.pos = 0;
    record.priorCursor = null;
    record.gen++;
    this.touch(record);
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
      // after = 0 (always compatible): this is the log the position now reads.
      record.logId = page.id;
      this.touch(record);
    }
    if (!sameEpoch(record.epoch, epoch)) {
      record.epoch = epoch;
      this.touch(record);
    }
    const applied = this.applyEntries(link, page.entries as LogEntry[], page.upTo, Array.isArray(page.prior) ? page.prior : []);
    // §4.5 (rev.3 M5): the cursor of a history cut before its join moves with the position it belongs to.
    const cursor = applied && typeof page.priorCursor === "string" ? page.priorCursor : applied ? null : record.priorCursor;
    if (cursor !== record.priorCursor) {
      record.priorCursor = cursor;
      this.touch(record);
    }
    record.pagesSinceWrite++;
    this.persist(record);
    if (!applied) return this.retryLater(link);
    if (page.done) {
      link.state = "live";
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
    if (!applied) {
      link.state = "paging";
      this.retryLater(link);
    }
  }

  /**
   * §4.6: apply entries in order, the position following each one (`pos`), and `upTo` at the end. Held
   * events are found by one batched read and skipped. A retryable failure stops at the entry before
   * it (false); an event of the "other" class failing five times in a row is skipped as poison.
   */
  private applyEntries(link: ReceiveLink, entries: LogEntry[], upTo: number, prior: readonly LogPriorBlock[] = []): boolean {
    const record = link.record;
    const ids: string[] = [];
    for (const block of prior) for (const e of Array.isArray(block?.entries) ? block.entries : []) if (typeof e?.env?.eventId === "string") ids.push(e.env.eventId);
    for (const e of entries) if (typeof e?.env?.eventId === "string") ids.push(e.env.eventId);
    const held = ids.length ? this.deps.store.logScan.held(ids) : new Set<string>();
    // §4.5: a join's history first. Its rows lie before the join, mostly below the position, so they
    // move nothing; any retryable failure leaves the position at `after` and the whole page or frame
    // comes again (rev.2 I7), the rows already applied then held.
    for (const block of prior) {
      if (typeof block?.threadId !== "string" || !Array.isArray(block.entries)) continue;
      const ctx: ApplyContext = { mode: record.mode, joinAt: typeof block.joinAt === "number" ? block.joinAt : 0 };
      for (const entry of block.entries) {
        if (!entry?.env || typeof entry.env.eventId !== "string" || held.has(entry.env.eventId)) continue;
        if (this.applyOne(link, entry, ctx) === "retry") return false;
      }
    }
    for (const entry of entries) {
      const env = entry?.env;
      if (typeof entry?.pos !== "number" || entry.pos <= record.pos) continue;
      if (!env || typeof env.eventId !== "string" || held.has(env.eventId)) {
        record.pos = entry.pos;
        continue;
      }
      if (this.applyOne(link, entry, { mode: record.mode }) === "retry") return false;
      record.pos = entry.pos;
    }
    if (upTo > record.pos) record.pos = upTo;
    this.touch(record);
    return true;
  }

  /**
   * Apply one entry (§4.6): `done` when it came to an outcome or was skipped as poison, `retry` when a
   * retryable failure stops the link before it. An event of the "other" class failing five times in a
   * row is skipped as poison (by eventId, rev.2 I7).
   */
  private applyOne(link: ReceiveLink, entry: LogEntry, ctx: ApplyContext): "done" | "retry" {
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
      this.deps.apply(env, link.peer, ctx);
      this.failures.delete(env.eventId);
      return "done";
    } catch (error) {
      const failure = this.deps.classify(error);
      if (failure.kind === "retry" && failure.poison) {
        const count = (this.failures.get(env.eventId) ?? 0) + 1;
        if (count >= POISON_AFTER) {
          this.failures.delete(env.eventId);
          if (this.poisoned.size >= POISON_MAX) this.poisoned.clear();
          this.poisoned.add(env.eventId);
          this.deps.skipped?.("poison");
          this.deps.log?.(`event ${env.eventId} from ${record.peer} failed ${count} times; skipped as poison`);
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
