import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import type { Store } from "./store.ts";

/**
 * Round 84 T5 (#319 P2): import a JSONL Thread into the `events` authority.
 *
 * This is a *strict* importer, unlike `Store.readEvents`, which silently skips malformed lines to
 * keep normal operation tolerant of a crash-torn journal. Import must be able to tell "every byte is
 * a well-formed envelope" from "there is a hole here", because the `events` table then answers "no
 * such event" as authoritative. A Thread that does not import cleanly stays on the `jsonl` authority
 * and is reported; it is never silently truncated.
 */

export interface MigrationFailure {
  threadId: string;
  file: string;
  /** 1-based line number of the first bad line. */
  line: number;
  /** Byte offset where the bad line starts. */
  byte: number;
  reason: "malformed" | "torn-tail" | "duplicate-id" | "missing-creation" | "no-file";
  detail: string;
}

export interface MigrationResult {
  migrated: number;
  skipped: number;
  failed: MigrationFailure[];
}

/** Parse a journal file strictly. Returns the envelopes, or the first failure. */
export function parseJournalStrict(file: string): { events: ThreadEnvelope[] } | { failure: Omit<MigrationFailure, "threadId"> } {
  if (!existsSync(file)) return { failure: { file, line: 0, byte: 0, reason: "no-file", detail: "journal file is missing" } };
  const buf = Buffer.alloc(64 * 1024);
  const fd = openSync(file, "r");
  let pos = 0;
  let line = 0;
  let carry = Buffer.alloc(0);
  let carryStart = 0;
  const events: ThreadEnvelope[] = [];
  const seen = new Map<string, string>();
  const consume = (raw: Buffer, atByte: number, terminated: boolean): Omit<MigrationFailure, "threadId"> | undefined => {
    line++;
    if (!raw.length) return undefined;
    let env: ThreadEnvelope;
    try { env = JSON.parse(raw.toString("utf8")) as ThreadEnvelope; }
    catch (error) {
      // A bad line at the very end without a trailing LF is a torn tail, not a corrupt middle.
      return { file, line, byte: atByte, reason: terminated ? "malformed" : "torn-tail", detail: (error as Error).message };
    }
    if (typeof env?.eventId !== "string" || !env.event || typeof env.event !== "object") {
      return { file, line, byte: atByte, reason: "malformed", detail: "not an envelope" };
    }
    const json = JSON.stringify(env);
    const prior = seen.get(env.eventId);
    if (prior !== undefined && prior !== json) {
      return { file, line, byte: atByte, reason: "duplicate-id", detail: `event id ${env.eventId} appears with different json` };
    }
    if (prior === undefined) { seen.set(env.eventId, json); events.push(env); }
    return undefined;
  };
  try {
    const size = statSync(file).size;
    while (pos < size) {
      const count = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      if (!count) break;
      const part = buf.subarray(0, count);
      let start = 0;
      for (let i = 0; i < part.length; i++) {
        if (part[i] !== 0x0a) continue;
        const segment = part.subarray(start, i);
        const raw = carry.length ? Buffer.concat([carry, segment]) : segment;
        const at = carry.length ? carryStart : pos + start;
        const bad = consume(raw, at, true);
        if (bad) return { failure: bad };
        carry = Buffer.alloc(0);
        start = i + 1;
      }
      if (start < part.length) {
        const rest = Buffer.from(part.subarray(start));
        if (!carry.length) carryStart = pos + start;
        carry = carry.length ? Buffer.concat([carry, rest]) : rest;
      }
      pos += count;
    }
    if (carry.length) {
      // Bytes after the last LF with no terminator: a complete final line without LF (valid) or a
      // torn write. JSON success means the former.
      const bad = consume(carry, carryStart, false);
      if (bad) return { failure: bad };
    }
    return { events };
  } finally {
    closeSync(fd);
  }
}

/** Import one Thread if it is not already under the sqlite authority. */
export function migrateThread(store: Store, meta: ThreadMeta): MigrationFailure | undefined {
  if (store.authorityOf(meta.threadId) === "sqlite") return undefined;
  const parsed = parseJournalStrict(meta.file);
  if ("failure" in parsed) return { threadId: meta.threadId, ...parsed.failure };
  const creation = parsed.events.find((e) => (e.event.type === "order.created" || e.event.type === "order.replaced") && e.event.order?.orderId === meta.orderId);
  if (parsed.events.length && !creation) {
    return { threadId: meta.threadId, file: meta.file, line: 0, byte: 0, reason: "missing-creation", detail: `no creation for Order ${meta.orderId}` };
  }
  store.importThreadEvents(meta.threadId, meta.file, parsed.events);
  return undefined;
}

/** Migrate every Thread that is not yet on the sqlite authority. Idempotent; resumable. */
export function migrateAllThreads(store: Store, opts: { limit?: number; log?: (m: string) => void } = {}): MigrationResult {
  const failed: MigrationFailure[] = [];
  let migrated = 0;
  let skipped = 0;
  const limit = opts.limit ?? 10_000;
  for (const meta of store.listThreads(limit)) {
    if (store.authorityOf(meta.threadId) === "sqlite") { skipped++; continue; }
    const failure = migrateThread(store, meta);
    if (failure) failed.push(failure);
    else migrated++;
  }
  if (failed.length) opts.log?.(`events migration: ${failed.length} thread(s) stayed on jsonl (${failed.slice(0, 5).map((f) => `${f.threadId}:${f.reason}`).join(", ")})`);
  store.setKv("eventsMigration", { done: true, migrated, skipped, failed: failed.length, at: Date.now() });
  return { migrated, skipped, failed };
}