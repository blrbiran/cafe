import { closeSync, fstatSync, mkdirSync, openSync, readSync, statSync, writeSync, type Stats } from "node:fs";
import { dirname } from "node:path";

/**
 * Round 92 (#319, measured by `scripts/perf-p99.ts`): open append handles for Thread journals.
 *
 * Exporting one event used to cost mkdir + open/fstat/read/close (tail check) + appendFileSync
 * (open/write/close) + two stats. On macOS a close after a write alone is ≈200 µs, and every event on
 * every Host paid it. A bounded set of open `a+` handles turns that into one write and one fstat.
 *
 * Soundness: before each write the path is stat'ed (≈3 µs) and compared with the handle's inode. A
 * file that was deleted or atomically replaced is reopened, so bytes never go to an unlinked inode.
 * An inode cannot be reused while we hold it open, so an equal (dev, ino) is the same file. Callers
 * that delete a journal call `drop(file)` first.
 */
export class AppendFds {
  private readonly open = new Map<string, { fd: number; dev: number; ino: number; end?: number }>();
  private readonly limit: number;

  constructor(limit = 64) {
    this.limit = limit;
  }

  /**
   * Append `text` (whole lines, ending in a newline) to `file`. When the file is non-empty and does
   * not end in a newline, a newline is written first so a torn line from another writer is
   * terminated. The tail byte is read only when the size is not where this handle's own last write
   * ended (that write ended in a newline). Returns the bytes written and the stats after the write.
   */
  append(file: string, text: string): { bytes: number; stats: Stats } {
    const h = this.handle(file);
    const fd = h.fd;
    try {
      const before = fstatSync(fd).size;
      let payload = text;
      if (before > 0 && before !== h.end) {
        const tail = Buffer.alloc(1);
        if (readSync(fd, tail, 0, 1, before - 1) === 1 && tail[0] !== 0x0a) payload = `\n${text}`;
      }
      const buf = Buffer.from(payload);
      let off = 0;
      while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
      const stats = fstatSync(fd);
      h.end = stats.size;
      return { bytes: buf.length, stats };
    } catch (error) {
      this.drop(file);
      throw error;
    }
  }

  /** Close `file`'s handle (before deleting or replacing the file). */
  drop(file: string): void {
    const h = this.open.get(file);
    if (!h) return;
    this.open.delete(file);
    try { closeSync(h.fd); } catch { /* already closed */ }
  }

  closeAll(): void {
    for (const file of [...this.open.keys()]) this.drop(file);
  }

  get size(): number {
    return this.open.size;
  }

  /** How many times a journal was opened (a perf gate: appends to an active Thread reuse the handle). */
  opens = 0;

  private handle(file: string): { fd: number; dev: number; ino: number; end?: number } {
    const h = this.open.get(file);
    if (h) {
      let same = false;
      try {
        const st = statSync(file);
        same = st.ino === h.ino && st.dev === h.dev;
      } catch { /* gone: reopen below */ }
      if (same) {
        this.open.delete(file);
        this.open.set(file, h);
        return h;
      }
      this.drop(file);
    }
    let fd: number;
    this.opens++;
    try {
      fd = openSync(file, "a+");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      mkdirSync(dirname(file), { recursive: true });
      fd = openSync(file, "a+");
    }
    const st = fstatSync(fd);
    const opened = { fd, dev: st.dev, ino: st.ino };
    this.open.set(file, opened);
    while (this.open.size > this.limit) this.drop(this.open.keys().next().value!);
    return opened;
  }
}
