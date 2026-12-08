import { close, closeSync, fstat, ftruncate, mkdir, open, read, readdir, rename, rm, rmdir, write } from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";

/**
 * Round 95 (#319 v11 §3): the JSONL files are a one-way mirror of `events`.
 *
 * SQLite is the only authority. This mirror copies committed rows into `<threadId>.jsonl` files so a
 * person or an agent can `grep` a Thread, and nothing ever reads them back at runtime. All file I/O
 * is asynchronous (libuv thread pool); the event loop pays one indexed SQL read per batch.
 *
 * Committed rows only (review C1): the mirror shares the daemon's connection, which sees an open
 * group's rows. Every read happens synchronously while no transaction is open; when one is, the run
 * stops and the Store's next COMMIT wakes it (`committed()`).
 *
 * Ordering: one run at a time, and a run handles removals, then heals, then one batch of rows by
 * `events.rowid`, so every file only ever receives its Thread's rows in seq order.
 *
 * Exactly once without per-Thread watermarks: the first time a run opens a file it reads back to the
 * last complete line, finds its event id and asks the authority for its seq; only rows past it are
 * written. A row whose seq is not the next one the file holds is a gap (an earlier write failed, or
 * the process died with the cursor behind), and the Thread is re-read from the file's last seq.
 */

const openP = promisify(open);
const writeP = promisify(write);
const closeP = promisify(close);
const readP = promisify(read);
const fstatP = promisify(fstat);
const ftruncateP = promisify(ftruncate);
const mkdirP = promisify(mkdir);
const rmP = promisify(rm);
const renameP = promisify(rename);
const readdirP = promisify(readdir);
const rmdirP = promisify(rmdir);

/** How long committed rows wait before a run copies them (one write per file per burst). */
export const MIRROR_DELAY_MS = 25;
const BATCH_ROWS = 2000;
const TAIL_CHUNK = 64 * 1024;
/** The tail search gives up past this (a line this long is not an envelope the daemon wrote). */
const TAIL_MAX = 64 * 1024 * 1024;
const OPEN_FILES = 64;
const RETRY_MAX_MS = 30_000;

export interface MirrorRow { r: number; threadId: string; seq: number; json: string }

/** What the mirror asks the authority. Every call is a short synchronous SQL read. */
export interface MirrorSource {
  /** A transaction is open on the connection: its rows are not committed yet. */
  busy(): boolean;
  /** Rows after `rowid`, in rowid order. */
  rowsAfter(rowid: number, limit: number): MirrorRow[];
  /** One Thread's rows after `seq`, in seq order. */
  threadRowsAfter(threadId: string, seq: number, limit: number): MirrorRow[];
  /** The Thread's mirror file, or undefined when the Thread is gone. */
  fileOf(threadId: string): string | undefined;
  /** The seq of an event of this Thread, or undefined. */
  seqOf(threadId: string, eventId: string): number | undefined;
  /** `MAX(rowid)` of `events`. */
  end(): number;
}

interface Handle { fd: number; threadId: string; /** The last seq the file holds. */ seq: number }

/** Thrown inside a run when a transaction opened between two awaits: stop, wait for the COMMIT. */
class Busy extends Error {}

export class JournalMirror {
  /** Every row at or below this rowid has been offered to its file. */
  cursor: number;
  /** Rows written, bytes written, failed writes (health). */
  readonly stats = { rows: 0, bytes: 0, failures: 0, opens: 0 };
  private readonly handles = new Map<string, Handle>();
  /** Threads to re-read from their file's last seq (a failed write, a gap, a legacy backlog). */
  private readonly retry = new Map<string, { attempts: number; at: number }>();
  /** Files whose Thread was deleted; removed at the start of the next run. */
  private readonly removals = new Map<string, string>();
  /** The lowest clamp seen while a run was under way (review I1): the run may not move past it. */
  private floor = Number.POSITIVE_INFINITY;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private waitingForCommit = false;
  private stopped = false;
  private readonly source: MirrorSource;
  private readonly log: (message: string) => void;
  private readonly onCursor: (cursor: number) => void;

  constructor(source: MirrorSource, cursor: number, opts: { log?: (message: string) => void; onCursor?: (cursor: number) => void } = {}) {
    this.source = source;
    this.cursor = cursor;
    this.log = opts.log ?? (() => {});
    this.onCursor = opts.onCursor ?? (() => {});
  }

  /** Rowids committed past the cursor (approximate rows: deleted rowids count too). */
  get lag(): number {
    return Math.max(0, this.source.end() - this.cursor);
  }

  get retrying(): number {
    return this.retry.size;
  }

  /** New rows committed: copy them soon. Only the daemon's Store kicks (the writer lease). */
  kick(delay = MIRROR_DELAY_MS): void {
    if (this.stopped || this.timer || this.running) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.run(); }, delay);
    this.timer.unref?.();
  }

  /** The Store committed: a run that stopped for an open transaction continues. */
  committed(): void {
    if (!this.waitingForCommit) return;
    this.waitingForCommit = false;
    this.kick(0);
  }

  /** Re-read these Threads from their files' last seq (the one-time migration's backlog). */
  heal(threadIds: Iterable<string>): void {
    for (const threadId of threadIds) this.retry.set(threadId, { attempts: 0, at: 0 });
    if (this.retry.size) this.kick(0);
  }

  /** A Thread was deleted: close its file and remove it (after any write already under way). */
  remove(threadId: string, file: string): void {
    this.removals.set(file, threadId);
    this.kick(0);
  }

  /** The authority dropped rows past the cursor's reach (SQLite reuses `max(rowid) + 1`). */
  clampCursor(end: number): void {
    this.floor = Math.min(this.floor, end);
    if (this.cursor > end) {
      this.cursor = end;
      this.onCursor(end);
    }
  }

  /** Resolve once every committed row (and every pending removal) has reached its file. */
  async drain(): Promise<void> {
    for (let i = 0; i < 1000 && !this.stopped; i++) {
      if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
      if (this.running) { await this.running; continue; }
      if (this.source.busy()) return; // a caller inside a transaction: nothing committed to wait for
      if (this.cursor >= this.source.end() && !this.removals.size && !this.retry.size) return;
      const failuresBefore = this.stats.failures;
      await this.run(true);
      // A file that cannot be written does not make drain spin: report and stop.
      if (this.stats.failures > failuresBefore && this.cursor >= this.source.end() && !this.removals.size) return;
    }
  }

  /**
   * Stop scheduling. Handles close once the run under way (if any) settles — closing a descriptor an
   * in-flight write still uses would let that write land in whatever reuses the number (review C3).
   */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.running) void this.running.finally(() => this.closeAll());
    else this.closeAll();
  }

  private closeAll(): void {
    for (const h of this.handles.values()) {
      try { closeSync(h.fd); } catch { /* already closed */ }
    }
    this.handles.clear();
  }

  private run(retryNow = false): Promise<void> {
    if (this.running) return this.running;
    const p = this.runOnce(retryNow).finally(() => {
      this.running = undefined;
      if (this.stopped || this.waitingForCommit) return;
      if (this.cursor < this.source.end() || this.removals.size) this.kick(0);
      else if (this.retry.size) {
        const next = Math.min(...[...this.retry.values()].map((r) => r.at));
        this.kick(Math.max(0, next - Date.now()));
      }
    });
    this.running = p;
    return p;
  }

  /** Read from the authority only while nothing uncommitted is visible on the connection. */
  private read<T>(fn: () => T): T {
    if (this.stopped) throw new Busy("stopped");
    if (this.source.busy()) {
      this.waitingForCommit = true;
      throw new Busy("transaction open");
    }
    return fn();
  }

  private async runOnce(retryNow: boolean): Promise<void> {
    this.floor = Number.POSITIVE_INFINITY;
    try {
      for (const [file, threadId] of [...this.removals]) {
        this.removals.delete(file);
        await this.removeFile(threadId, file);
      }
      const now = Date.now();
      for (const [threadId, r] of [...this.retry]) {
        if (!retryNow && r.at > now) continue;
        await this.heal1(threadId);
      }
      const rows = this.read(() => this.source.rowsAfter(this.cursor, BATCH_ROWS));
      if (!rows.length) return;
      const byThread = new Map<string, MirrorRow[]>();
      for (const row of rows) {
        const list = byThread.get(row.threadId);
        if (list) list.push(row);
        else byThread.set(row.threadId, [row]);
      }
      for (const [threadId, list] of byThread) {
        list.sort((a, b) => a.seq - b.seq);
        await this.writeRows(threadId, list);
      }
      // A delete during the awaits above may have freed rowids below this batch's end (review I1).
      this.cursor = Math.min(rows[rows.length - 1]!.r, this.floor);
      this.onCursor(this.cursor);
    } catch (error) {
      // Busy: nothing past the last completed step was claimed; the COMMIT (or the next open) resumes.
      if (!(error instanceof Busy)) this.log(`journal mirror: ${(error as Error).message}`);
    }
  }

  /** Re-read a Thread from the last seq its file holds (after a failure, a gap, or the migration). */
  private async heal1(threadId: string): Promise<void> {
    const file = this.read(() => this.source.fileOf(threadId));
    if (!file) { this.retry.delete(threadId); return; }
    const h = await this.handle(threadId, file).catch((error: Error) => this.failed(threadId, file, error));
    if (!h) return;
    for (;;) {
      const rows = this.read(() => this.source.threadRowsAfter(threadId, h.seq, BATCH_ROWS));
      if (!rows.length) break;
      if (!(await this.append(threadId, file, h, rows))) return;
    }
    this.retry.delete(threadId);
  }

  private async writeRows(threadId: string, rows: MirrorRow[]): Promise<void> {
    if (this.retry.has(threadId)) return; // the retry pass owns this Thread until it heals
    const file = this.read(() => this.source.fileOf(threadId));
    if (!file) return; // the Thread was deleted after these rows committed
    const h = await this.handle(threadId, file).catch((error: Error) => this.failed(threadId, file, error));
    if (!h) return;
    const fresh = rows.filter((row) => row.seq > h.seq);
    if (!fresh.length) return;
    if (fresh[0]!.seq !== h.seq + 1) {
      // A gap: rows the file should already hold are missing. Read them from the authority.
      await this.heal1(threadId);
      return;
    }
    await this.append(threadId, file, h, fresh);
  }

  private async append(threadId: string, file: string, h: Handle, rows: MirrorRow[]): Promise<boolean> {
    const buf = Buffer.from(rows.map((row) => `${row.json}\n`).join(""));
    try {
      let off = 0;
      while (off < buf.length) off += (await writeP(h.fd, buf, off, buf.length - off, null)).bytesWritten;
      h.seq = rows[rows.length - 1]!.seq;
      this.stats.rows += rows.length;
      this.stats.bytes += buf.length;
      return true;
    } catch (error) {
      // The file may now end in a torn line: forget the handle so the next open re-reads the tail.
      this.drop(file);
      this.failed(threadId, file, error as Error);
      return false;
    }
  }

  private failed(threadId: string, file: string, error: Error): undefined {
    if (error instanceof Busy) throw error;
    this.stats.failures++;
    const attempts = (this.retry.get(threadId)?.attempts ?? 0) + 1;
    this.retry.set(threadId, { attempts, at: Date.now() + Math.min(RETRY_MAX_MS, 100 * 2 ** attempts) });
    this.log(`journal mirror: ${file}: ${error.message}`);
    return undefined;
  }

  /** An open append handle for `file`, positioned after a tail check on first open. */
  private async handle(threadId: string, file: string): Promise<Handle> {
    const known = this.handles.get(file);
    if (known && known.threadId === threadId) {
      this.handles.delete(file);
      this.handles.set(file, known);
      return known;
    }
    if (known) this.drop(file);
    let fd = await this.openAppend(file);
    let seq: number;
    try {
      const tail = await this.tailSeq(threadId, file, fd);
      if (tail === "orphan") {
        // The file holds a Thread the authority does not know (a stale file, a recreated id):
        // keep it aside rather than appending a second history after it (review I2).
        await closeP(fd);
        await renameP(file, `${file}.orphaned-${Date.now()}`);
        this.log(`journal mirror: ${file}: last line names an event the authority does not hold; kept as .orphaned`);
        fd = await this.openAppend(file);
        seq = 0;
      } else seq = tail;
    } catch (error) {
      await closeP(fd).catch(() => {});
      throw error;
    }
    if (this.stopped) {
      closeSync(fd);
      throw new Busy("stopped");
    }
    const h: Handle = { fd, threadId, seq };
    this.handles.set(file, h);
    while (this.handles.size > OPEN_FILES) this.drop(this.handles.keys().next().value!);
    return h;
  }

  private async openAppend(file: string): Promise<number> {
    this.stats.opens++;
    try {
      return await openP(file, "a+");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || this.stopped) throw error;
      await mkdirP(dirname(file), { recursive: true });
      return await openP(file, "a+");
    }
  }

  /**
   * The seq of the last complete line (0 when the file is empty), or "orphan" when that line names an
   * event this Thread does not hold. A torn last line (a write cut short) is truncated away.
   */
  private async tailSeq(threadId: string, file: string, fd: number): Promise<number | "orphan"> {
    const { size } = await fstatP(fd);
    let end = size;
    let carry = Buffer.alloc(0);
    let tornChecked = false;
    // Read backwards in chunks until one complete line is found (review I2: a final report can be
    // longer than one chunk).
    for (let pos = size; pos > 0 && size - pos < TAIL_MAX;) {
      const length = Math.min(TAIL_CHUNK, pos);
      pos -= length;
      const buf = Buffer.alloc(length);
      const { bytesRead } = await readP(fd, buf, 0, length, pos);
      carry = Buffer.concat([buf.subarray(0, bytesRead), carry]);
      if (!tornChecked) {
        tornChecked = true;
        if (carry[carry.length - 1] !== 0x0a) {
          const cut = carry.lastIndexOf(0x0a);
          if (cut < 0 && pos > 0) { tornChecked = false; continue; }
          end = pos + cut + 1;
          await ftruncateP(fd, end);
          carry = carry.subarray(0, cut + 1);
          this.log(`journal mirror: ${file}: truncated a torn last line`);
        }
      }
      // `carry` ends at a newline; the last line is between the previous newline and it.
      const last = carry.lastIndexOf(0x0a, carry.length - 2);
      if (last < 0 && pos > 0) continue;
      const line = carry.subarray(last + 1, carry.length - 1).toString("utf8");
      if (!line) return 0;
      const id = eventIdOf(line);
      const seq = id === undefined ? undefined : this.read(() => this.source.seqOf(threadId, id));
      return seq ?? "orphan";
    }
    return end === 0 ? 0 : "orphan";
  }

  private drop(file: string): void {
    const h = this.handles.get(file);
    if (!h) return;
    this.handles.delete(file);
    close(h.fd, () => {});
  }

  private async removeFile(threadId: string, file: string): Promise<void> {
    this.drop(file);
    this.retry.delete(threadId);
    try {
      await rmP(file, { force: true });
      const dir = dirname(file);
      if (!(await readdirP(dir)).length) await rmdirP(dir).catch(() => {});
    } catch (error) {
      this.log(`journal mirror: remove ${file}: ${(error as Error).message}`);
    }
    // A Thread recreated with the same id before this removal ran has rows of its own: write them.
    if (this.read(() => this.source.fileOf(threadId))) await this.heal1(threadId);
  }
}

/** The `eventId` of one JSONL line, or undefined when the line is not an envelope. */
function eventIdOf(line: string): string | undefined {
  try {
    const value = JSON.parse(line) as { eventId?: unknown };
    return typeof value.eventId === "string" ? value.eventId : undefined;
  } catch {
    return undefined;
  }
}
