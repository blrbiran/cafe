import { closeSync, fstatSync, openSync, readSync, statSync, type Stats } from "node:fs";
import type { OrderAssignment, OrderAssignmentReference, ThreadEnvelope } from "@cafe/protocol";

/**
 * A derived, disposable index over one Thread's JSONL journal.
 *
 * JSONL stays authoritative: the index only records byte offsets so a point lookup does not
 * re-parse a whole file. Every read still returns the envelope parsed from the journal line.
 * Any doubt (missing file, changed stat signature, oversized file, IO error) means "no index"
 * and the caller falls back to the original scan.
 */
export interface JournalIndexOptions {
  /** Files larger than this are not indexed. */
  maxFileBytes?: number;
  /** Total indexed file bytes retained (the accounting unit, not heap bytes). */
  maxTotalBytes?: number;
  maxEntries?: number;
  /** A pathological file with more lines than this is not indexed (bounds offset memory). */
  maxLinesPerFile?: number;
}

export interface JournalIndexStats {
  files: number;
  bytes: number;
  hits: number;
  misses: number;
  rebuilds: number;
  evictions: number;
  /** Journal lines and bytes actually read through the index since process start. */
  readLines: number;
  readBytes: number;
  /** Indexed read-back I/O, including read-ahead and line-boundary checks; not build or scan I/O. */
  readIoBytes: number;
}

export interface JournalIndexEntry {
  signature: string;
  bytes: number;
  offsets: number[];
  byOrder: Map<string, number[]>;
  byEventId: Map<string, number>;
  eventIdsReliable: boolean;
  byAssignment: Map<string, number[]>;
  /** Events that are `order.replaced` for an earlier Order (matched by `previousOrderId`). */
  replacementOf: Map<string, number[]>;
}

const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 128;
const DEFAULT_MAX_LINES_PER_FILE = 1_000_000;

const push = (map: Map<string, number[]>, key: string, offset: number): void => {
  const list = map.get(key);
  if (list) list.push(offset);
  else map.set(key, [offset]);
};

/** A syntactically valid line is only indexable if it is actually an envelope. */
const isEnvelope = (value: unknown): value is ThreadEnvelope => {
  if (!value || typeof value !== "object") return false;
  const env = value as { event?: unknown; orderId?: unknown; threadId?: unknown };
  return typeof env.orderId === "string" && typeof env.threadId === "string" && !!env.event && typeof env.event === "object";
};

const assignmentsOf = (env: ThreadEnvelope): Array<OrderAssignment | OrderAssignmentReference> => {
  try {
    const event = env.event;
    if (!event || typeof event !== "object") return [];
    if (event.type === "order.assigned") return [event.assignment];
    if (event.type === "order.replaced" && event.order.orderId === env.orderId && event.order.threadId === env.threadId) {
      return event.assignments ?? [];
    }
    return [];
  } catch {
    // A malformed envelope is skipped, like the original scan skips an unparseable line.
    return [];
  }
};

export function fileSignature(stat: Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function noteEventId(entry: JournalIndexEntry, env: ThreadEnvelope, offset: number): void {
  if (typeof env.eventId !== "string") {
    entry.eventIdsReliable = false;
    return;
  }
  entry.byEventId.set(env.eventId, entry.byEventId.has(env.eventId) ? -1 : offset);
}

/** The stat signature that makes a cached index stale when the file is appended, replaced or truncated. */
function signatureOf(file: string): string | undefined {
  try {
    return fileSignature(statSync(file));
  } catch {
    return undefined;
  }
}

export class JournalIndex {
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxEntries: number;
  private readonly maxLinesPerFile: number;
  private readonly entries = new Map<string, JournalIndexEntry>();
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private rebuilds = 0;
  private evictionCount = 0;
  private readLines = 0;
  private readBytes = 0;
  private readIoBytes = 0;

  constructor(opts: JournalIndexOptions = {}) {
    this.maxFileBytes = Math.max(0, opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
    this.maxTotalBytes = Math.max(0, opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES);
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.maxLinesPerFile = Math.max(1, opts.maxLinesPerFile ?? DEFAULT_MAX_LINES_PER_FILE);
  }

  /**
   * The current index for `file`, rebuilding when the stat signature changed. Returns `undefined`
   * when the file is absent, larger than the per-file cap, or unreadable.
   */
  get(file: string): JournalIndexEntry | undefined {
    const signature = signatureOf(file);
    if (!signature) {
      this.drop(file);
      this.misses++;
      return undefined;
    }
    const cached = this.entries.get(file);
    if (cached && cached.signature === signature) {
      this.hits++;
      this.touch(file, cached);
      return cached;
    }
    const built = this.build(file, signature);
    if (!built) {
      this.drop(file);
      this.misses++;
      return undefined;
    }
    this.rebuilds++;
    if (cached) this.totalBytes -= cached.bytes;
    this.entries.delete(file);
    this.entries.set(file, built);
    this.totalBytes += built.bytes;
    this.evict();
    return built;
  }

  /**
   * Extend a cached index after this process appended `env` at `offset`. `preSignature` is the
   * entry signature observed before the append, `preSize` the file size at that observation, and
   * `expectedSize` the size the append should produce. Any mismatch means another writer was
   * involved, so the entry is dropped and the next lookup rebuilds.
   */
  noteAppend(file: string, offset: number, env: ThreadEnvelope, preSignature: string | undefined, preSize: number, expectedSize: number): void {
    const entry = this.entries.get(file);
    if (!entry || !preSignature || entry.signature !== preSignature) {
      this.drop(file);
      return;
    }
    if (!isEnvelope(env)) {
      this.drop(file);
      return;
    }
    let current: string | undefined;
    let size = -1;
    try {
      const stat = statSync(file);
      if (!preSignature.startsWith(`${stat.dev}:${stat.ino}:`)) {
        this.drop(file);
        return;
      }
      current = fileSignature(stat);
      size = stat.size;
    } catch {
      this.drop(file);
      return;
    }
    // `offset` is the new line's start. The cached entry must describe exactly the bytes that were
    // on disk before this append, and the append must have produced exactly the expected size.
    if (entry.bytes !== preSize || size !== expectedSize || offset < preSize ||
        size > this.maxFileBytes || entry.offsets.length >= this.maxLinesPerFile) {
      this.drop(file);
      return;
    }
    if (entry.offsets[entry.offsets.length - 1] === offset) {
      // Already indexed (a retried noteAppend); keep the newer signature.
      this.replaceSignature(file, entry, current, size);
      return;
    }
    entry.offsets.push(offset);
    noteEventId(entry, env, offset);
    const event = env.event;
    push(entry.byOrder, env.orderId, offset);
    for (const assignment of assignmentsOf(env)) push(entry.byAssignment, assignment.assignmentId, offset);
    if (event.type === "order.replaced" && event.previousOrderId) push(entry.replacementOf, event.previousOrderId, offset);
    this.replaceSignature(file, entry, current, size);
  }

  invalidate(file: string): void {
    this.drop(file);
  }

  invalidateAll(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  stats(): JournalIndexStats {
    return {
      files: this.entries.size,
      bytes: this.totalBytes,
      hits: this.hits,
      misses: this.misses,
      rebuilds: this.rebuilds,
      evictions: this.evictionCount,
      readLines: this.readLines,
      readBytes: this.readBytes,
      readIoBytes: this.readIoBytes,
    };
  }

  /** Record journal bytes read through an indexed lookup, for the bounded-read evidence. */
  noteRead(lines: number, bytes: number): void {
    this.readLines += lines;
    this.readBytes += bytes;
  }

  noteReadIo(bytes: number): void {
    this.readIoBytes += bytes;
  }

  private build(file: string, signature: string): JournalIndexEntry | undefined {
    let buf: Buffer;
    let fd: number | undefined;
    try {
      const named = statSync(file);
      if (!named.isFile() || named.size > this.maxFileBytes || fileSignature(named) !== signature) return undefined;
      fd = openSync(file, "r");
      if (fileSignature(fstatSync(fd)) !== signature) return undefined;
      // Read exactly the checked size: a concurrent grow cannot enlarge this allocation.
      buf = Buffer.allocUnsafe(named.size);
      let at = 0;
      while (at < buf.length) {
        const n = readSync(fd, buf, at, buf.length - at, at);
        if (!n) return undefined;
        at += n;
      }
      if (fileSignature(fstatSync(fd)) !== signature || signatureOf(file) !== signature) return undefined;
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    const entry: JournalIndexEntry = {
      signature,
      bytes: buf.length,
      offsets: [],
      byOrder: new Map(),
      byEventId: new Map(),
      eventIdsReliable: true,
      byAssignment: new Map(),
      replacementOf: new Map(),
    };
    let start = 0;
    const take = (end: number): void => {
      if (end <= start) return;
      entry.offsets.push(start);
      try {
        const parsed: unknown = JSON.parse(buf.subarray(start, end).toString("utf8"));
        if (!isEnvelope(parsed)) {
          // The exact compatibility scan may observe a valid JSON non-envelope (including null).
          entry.eventIdsReliable = false;
          return;
        }
        const env = parsed;
        noteEventId(entry, env, start);
        push(entry.byOrder, env.orderId, start);
        for (const assignment of assignmentsOf(env)) push(entry.byAssignment, assignment.assignmentId, start);
        const event = env.event;
        if (event.type === "order.replaced" && event.previousOrderId) push(entry.replacementOf, event.previousOrderId, start);
      } catch {
        // A torn, scalar or otherwise malformed line is skipped like the original scan.
      }
    };
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] !== 0x0a) continue;
      take(i);
      if (entry.offsets.length > this.maxLinesPerFile) return undefined;
      start = i + 1;
    }
    // A valid final JSON line without a trailing LF is still a journal record (`readEvents` and
    // `scanBackward` both accept it). A later append adds a separator; the offset stays valid.
    if (start < buf.length) take(buf.length);
    return entry.offsets.length <= this.maxLinesPerFile ? entry : undefined;
  }

  private replaceSignature(file: string, entry: JournalIndexEntry, signature: string | undefined, size: number): void {
    if (!signature) {
      this.drop(file);
      return;
    }
    this.totalBytes -= entry.bytes;
    entry.signature = signature;
    entry.bytes = size;
    this.totalBytes += size;
    this.touch(file, entry);
    this.evict();
  }

  private touch(file: string, entry: JournalIndexEntry): void {
    this.entries.delete(file);
    this.entries.set(file, entry);
  }

  private drop(file: string): void {
    const entry = this.entries.get(file);
    if (!entry) return;
    this.entries.delete(file);
    this.totalBytes -= entry.bytes;
  }

  private evict(): void {
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) return;
      this.drop(oldest);
      this.evictionCount++;
    }
  }
}
