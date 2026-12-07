import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import type { ThreadEnvelope } from "@cafe/protocol";
import { parseEnvelope } from "./store.ts";

/**
 * Round 85 (#319 Phase 1): reading a journal file into the `events` authority.
 *
 * This is the only place that reads a `.jsonl`. Everything else asks SQL. The importer is tolerant in
 * exactly the way the old readers were — a malformed middle line is skipped, a torn last line is
 * ignored — because a stricter rule would make a crash-damaged Thread unreadable forever, and the
 * point of the rework is that nobody has to intervene.
 *
 * It is also strict about ids within one file: the same `event_id` with a different payload is
 * reported, and the first row wins. Two rows for one id would let a replay change history.
 */

/**
 * Round 86 (#319 Phase 2, P2.0): the journal IO a call performed.
 *
 * A steady-state append must not read history. That is a claim about bytes, not milliseconds, so it
 * is asserted with counters: a wall-clock ratio on a shared machine is noise, and the old slope was
 * invisible to the health page because it never showed as an import.
 */
export const journalIoStats = { bytesRead: 0, prefixHashCalls: 0 };
export function resetJournalIoStats(): void {
  journalIoStats.bytesRead = 0;
  journalIoStats.prefixHashCalls = 0;
}

export interface ImportReport {
  threadId: string;
  imported: number;
  /** Lines that could not be parsed as an envelope, with their 1-based line number. */
  skipped: Array<{ line: number; byte: number; reason: string }>;
  /** Ids seen twice with different payloads; the first row wins and this list is the alarm. */
  conflicts: Array<{ eventId: string; line: number }>;
  /** True when the file did not end with a newline when it was imported. */
  tornTail: boolean;
}

export interface JournalPage {
  events: ThreadEnvelope[];
  report: Omit<ImportReport, "threadId">;
  /** The byte offset after the last complete record consumed. The next page starts here. */
  next: number;
  /** True when `next` reached the end of the file. */
  complete: boolean;
}

/**
 * Parse a journal, preserving order, reporting what could not be read.
 *
 * `from`/`maxBytes` make one call bounded: a sweep reads a page of whole records, records how far it
 * got, and the next sweep continues. A Thread with a long history is therefore imported in bounded
 * steps rather than in one synchronous full-history parse on its first read.
 */
export function readJournalFile(file: string, opts: { from?: number; maxBytes?: number } = {}): JournalPage {
  const report: Omit<ImportReport, "threadId"> = { imported: 0, skipped: [], conflicts: [], tornTail: false };
  const from = Math.max(0, opts.from ?? 0);
  if (!existsSync(file)) return { events: [], report, next: from, complete: true };
  const size = statSync(file).size;
  if (size === 0) return { events: [], report, next: 0, complete: true };
  if (from >= size) return { events: [], report, next: size, complete: true };
  const budget = opts.maxBytes && opts.maxBytes > 0 ? opts.maxBytes : Number.POSITIVE_INFINITY;

  const fd = openSync(file, "r");
  const events: ThreadEnvelope[] = [];
  const seen = new Map<string, string>();
  const chunk = Buffer.alloc(Math.min(64 * 1024, Math.max(1, size - from)));
  let carry = Buffer.alloc(0);
  let carryStart = from;
  let pos = from;
  let next = from;
  let line = 0;

  const consume = (raw: Buffer, byte: number): void => {
    line++;
    if (!raw.length) return;
    const env = parseEnvelope(raw);
    if (!env) {
      report.skipped.push({ line, byte, reason: "not an envelope" });
      return;
    }
    const json = JSON.stringify(env);
    const prior = seen.get(env.eventId);
    if (prior !== undefined) {
      if (prior !== json) report.conflicts.push({ eventId: env.eventId, line });
      return;
    }
    seen.set(env.eventId, json);
    events.push(env);
  };

  try {
    while (pos < size) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, size - pos), pos);
      if (!count) break;
      journalIoStats.bytesRead += count;
      const part = chunk.subarray(0, count);
      let start = 0;
      for (let i = 0; i < part.length; i++) {
        if (part[i] !== 0x0a) continue;
        const segment = part.subarray(start, i);
        consume(carry.length ? Buffer.concat([carry, segment]) : segment, carry.length ? carryStart : pos + start);
        carry = Buffer.alloc(0);
        start = i + 1;
        next = pos + start;
      }
      if (start < part.length) {
        const rest = Buffer.from(part.subarray(start));
        if (!carry.length) carryStart = pos + start;
        carry = carry.length ? Buffer.concat([carry, rest]) : rest;
      }
      pos += count;
      // Stop on a record boundary once this page has done its share of work. A pending `carry` is an
      // incomplete line; it is re-read by the next page rather than committed half-parsed.
      //
      // Round 86: `next` is only updated when an LF is consumed, so testing `next - from` charged a
      // whole read chunk against the budget. One 64 KiB chunk therefore consumed nothing, the loop ran
      // to EOF, and the "2 MiB bounded page" in `importFile` was a full synchronous parse of any
      // journal up to 64 KiB * chunk-count. Compare bytes *read* against the budget instead.
      if (!carry.length && pos - from >= budget) break;
    }
    if (carry.length) {
      // Bytes after the last LF: either a complete record that merely lacks its terminator, or a torn
      // write. A parse failure here is the torn tail, and must not be reported as a bad middle line.
      const before = report.skipped.length;
      consume(carry, carryStart);
      if (report.skipped.length > before) {
        report.skipped.pop();
        report.tornTail = true;
      }
      if (!report.tornTail) next = size; // a complete unterminated record was consumed
    }
  } finally {
    closeSync(fd);
  }
  report.imported = events.length;
  return { events, report, next, complete: next >= size };
}

/** The signature of a file's identity and extent; a change means it was replaced or appended to. */
export function statSignature(stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

/** A hash of the first `length` bytes, or "" when the file cannot be read. */
export function prefixHash(file: string, length: number): string {
  if (length <= 0) return "";
  journalIoStats.prefixHashCalls++;
  try {
    const buf = Buffer.alloc(length);
    const fd = openSync(file, "r");
    try {
      const count = readSync(fd, buf, 0, length, 0);
      journalIoStats.bytesRead += count;
      return createHash("sha256").update(buf.subarray(0, count)).digest("hex");
    } finally { closeSync(fd); }
  } catch { return ""; }
}

/** The signature of the file on disk, or "" when it is absent. */
export function fileStatSignature(file: string): string {
  try { return statSignature(statSync(file)); } catch { return ""; }
}