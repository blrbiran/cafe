import type { LogEntry, LogEpoch, LogMode, ThreadEnvelope } from "@cafe/protocol";
import type { Peer, RpcError } from "@cafe/protocol/peer";
import type { FailureClass, RecordOutcome } from "../record-outcome.ts";
import type { Store } from "../store.ts";

/** §4.4, §4.9: a link with work to retry (a failed or refused request) asks again after this long. */
export const RETRY_MS = 2_000;
/** §4.7: a position is written at most this often per record (step 3 piggybacks it on the next BEGIN). */
const WRITE_EVERY_MS = 2_000;
/** §4.7 (rev.7 M8): …or after this many applied pages, whichever comes first. */
const WRITE_EVERY_PAGES = 16;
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
  apply(env: ThreadEnvelope, peer: Peer): RecordOutcome;
  /** Which class a throw from `apply` is (§3.4's table). */
  classify(error: unknown): FailureClass;
  /** A skipped poison event, for the health counters. */
  skipped?(code: string): void;
  log?: (message: string) => void;
  now?: () => number;
  retryMs?: number;
  requestTimeoutMs?: number;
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
    const applied = this.applyEntries(link, page.entries as LogEntry[], page.upTo);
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
    const applied = this.applyEntries(link, Array.isArray(frame.entries) ? frame.entries : [], frame.upTo);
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
  private applyEntries(link: ReceiveLink, entries: LogEntry[], upTo: number): boolean {
    const record = link.record;
    const ids = entries.map((e) => e?.env?.eventId).filter((id): id is string => typeof id === "string");
    const held = ids.length ? this.deps.store.logScan.held(ids) : new Set<string>();
    for (const entry of entries) {
      const env = entry?.env;
      if (typeof entry?.pos !== "number" || entry.pos <= record.pos) continue;
      if (!env || typeof env.eventId !== "string" || held.has(env.eventId)) {
        record.pos = entry.pos;
        continue;
      }
      if (this.poisoned.has(env.eventId)) {
        this.deps.skipped?.("poison");
        record.pos = entry.pos;
        continue;
      }
      // §4.3 (rev.2 MINOR 8): the entry's origin and position are the sender's columns.
      if (env.originHost === undefined && typeof entry.originHost === "string") env.originHost = entry.originHost;
      if (env.originSeq === undefined && typeof entry.originSeq === "number") env.originSeq = entry.originSeq;
      try {
        this.deps.apply(env, link.peer);
        this.failures.delete(env.eventId);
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
            record.pos = entry.pos;
            this.touch(record);
            continue;
          }
          if (this.failures.size >= POISON_MAX) this.failures.clear();
          this.failures.set(env.eventId, count);
        }
        this.touch(record);
        this.deps.log?.(`event ${env.eventId} from ${record.peer} not applied (${failure.kind === "retry" ? failure.reason : failure.code}); the link retries from it`);
        return false;
      }
      record.pos = entry.pos;
    }
    if (upTo > record.pos) record.pos = upTo;
    this.touch(record);
    return true;
  }

  /**
   * §4.7, step 2's simple path (step 3: piggyback on the next BEGIN). A changed record is written at
   * most every 2 s or 16 pages, as one statement of the open group when there is one (it commits with
   * the events it covers) or a one-row transaction; `dirty` clears only when that write commits. A
   * change not written yet is written by a timer, and at `stop()`.
   */
  private persist(record: LogRecord, force = false): void {
    if (!record.dirty || record.logId === null) return;
    if (!force && this.now() - record.writtenAt < WRITE_EVERY_MS && record.pagesSinceWrite < WRITE_EVERY_PAGES) {
      this.scheduleFlush();
      return;
    }
    const { store } = this.deps;
    if (store.isClosed) return;
    const version = record.version;
    try {
      store.transaction(() => store.logReceived.put({
        peer: record.peer, logId: record.logId!, mode: record.mode, epochN: record.epoch?.n ?? null, epochRun: record.epoch?.run ?? null,
        pos: record.pos, priorCursor: record.priorCursor, ownOrigin: record.ownOrigin,
      }));
      store.afterCommit(() => {
        record.writtenAt = this.now();
        record.pagesSinceWrite = 0;
        if (record.version === version) record.dirty = false;
        else this.scheduleFlush();
      });
    } catch (error) {
      this.deps.log?.(`log position of ${record.peer} not written: ${(error as Error).message}`);
      this.scheduleFlush();
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.stopped) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      for (const record of this.records.values()) this.persist(record);
    }, WRITE_EVERY_MS);
    this.flushTimer.unref?.();
  }

  /** The daemon stops: no more requests; every changed position is written. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    for (const link of this.links.values()) clearTimeout(link.retry);
    this.links.clear();
    for (const record of this.records.values()) this.persist(record, true);
  }
}
