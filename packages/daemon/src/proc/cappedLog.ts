import { appendFileSync, closeSync, constants, copyFileSync, fstatSync, ftruncateSync, openSync, readSync, renameSync, statSync, truncateSync, writeSync } from "node:fs";

// Adapted from ccloop src/runtime/streamLines.ts (CappedLineFile): positional writes through a kept-open
// descriptor (bytes are on disk when write() returns, so a SIGKILLed daemon loses nothing it accepted); when a
// chunk would pass the cap the file is cut back to the last complete line and a marker is written there.

export const LOG_CAP_BYTES = 16 * 1024 * 1024;
export const logTruncatedMarker = (atBytes: number): string =>
  `[cafe] log truncated at ${atBytes} bytes (cap reached); later output from this worker is discarded until it restarts\n`;

export class CappedLineFile {
  private readonly fd: number;
  private size: number;
  private lastLineEnd: number;
  private stopped = false;
  private closed = false;
  truncatedAt: number | null = null;

  private readonly cap: number;
  private readonly marker?: (atBytes: number) => string;

  constructor(path: string, cap: number, marker?: (atBytes: number) => string) {
    this.cap = cap;
    this.marker = marker;
    this.fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    this.size = fstatSync(this.fd).size;
    this.lastLineEnd = this.size;
  }

  write(chunk: Buffer): void {
    if (this.stopped || this.closed) return;
    try {
      if (this.size + chunk.length <= this.cap) {
        this.writeAt(chunk, this.size);
        const newline = chunk.lastIndexOf(10);
        if (newline >= 0) this.lastLineEnd = this.size + newline + 1;
        this.size += chunk.length;
        return;
      }
      const room = this.cap - this.size;
      const newline = room > 0 ? chunk.subarray(0, room).lastIndexOf(10) : -1;
      let end = this.lastLineEnd;
      if (newline >= 0) {
        this.writeAt(chunk.subarray(0, newline + 1), this.size);
        end = this.size + newline + 1;
      }
      this.stopped = true;
      this.truncatedAt = end;
      const marker = this.marker === undefined ? Buffer.alloc(0) : Buffer.from(this.marker(end), "utf8");
      if (marker.length > 0) this.writeAt(marker, end);
      ftruncateSync(this.fd, end + marker.length);
      this.size = end + marker.length;
    } catch (error) {
      this.stopped = true;
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    closeSync(this.fd);
  }

  get sizeBytes(): number {
    return this.size;
  }

  private writeAt(bytes: Buffer, position: number): void {
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(this.fd, bytes, offset, bytes.length - offset, position + offset);
  }
}

/**
 * Open a worker log for a new launch. A log already past half the cap is rotated to `<path>.1` (one generation
 * kept), so restarts keep recent history without the file growing without bound.
 */
export function openWorkerLog(path: string, cap = LOG_CAP_BYTES): RotatingLog {
  return new RotatingLog(path, cap, logTruncatedMarker);
}

/** The whole lines in the last `bytes` of a file. */
function lastLines(path: string, bytes: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    const size = fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, bytes));
    readSync(fd, tail, 0, tail.length, size - tail.length);
    return tail.length < size ? tail.subarray(tail.indexOf(10) + 1) : tail;
  } finally {
    closeSync(fd);
  }
}

/**
 * Keep a log under the cap that another process appends to by itself (O_APPEND): copy it to `<path>.1` and
 * keep only its last lines, which say how the writer is doing. The writer needs no pipe, so it loses nothing
 * when it exits or when this process does. Lines written during the copy are lost.
 */
export function capAppendedLog(path: string, cap = LOG_CAP_BYTES): void {
  try {
    if (statSync(path).size < cap) return;
    copyFileSync(path, `${path}.1`);
    const tail = lastLines(`${path}.1`, 64 * 1024);
    truncateSync(path);
    appendFileSync(path, tail);
  } catch {
    // Best effort: no log yet, or no room for the copy. Logging must never stop the writer.
  }
}

/**
 * The live sink while a worker runs (#125): unlike a hard-capped log it keeps taking output, rotating the
 * previous generation to `<path>.1` when the cap is reached. A verbose worker therefore never goes permanently
 * silent — the newest lines stay readable and the oldest are dropped.
 */
export class RotatingLog {
  private current: CappedLineFile;
  private size = 0;
  truncatedAt: number | null = null;
  private readonly path: string;
  private readonly cap: number;
  private readonly marker?: (atBytes: number) => string;

  constructor(path: string, cap = LOG_CAP_BYTES, marker?: (atBytes: number) => string) {
    this.path = path;
    this.cap = cap;
    this.marker = marker;
    this.current = new CappedLineFile(path, cap, marker);
    this.size = this.current.sizeBytes;
  }

  write(chunk: Buffer): void {
    if (this.size + chunk.length > this.cap) this.rotate();
    this.current.write(chunk);
    this.size = this.current.sizeBytes;
    if (this.current.truncatedAt !== null) this.truncatedAt = this.current.truncatedAt;
  }

  close(): void {
    this.current.close();
  }

  get sizeBytes(): number {
    return this.size;
  }

  private rotate(): void {
    try {
      this.current.close();
      renameSync(this.path, `${this.path}.1`);
    } catch {
      // rotation is best effort; keep appending if it fails
    }
    this.current = new CappedLineFile(this.path, this.cap, this.marker);
    this.size = this.current.sizeBytes;
    this.truncatedAt = 0;
  }
}
