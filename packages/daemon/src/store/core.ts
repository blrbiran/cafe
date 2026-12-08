import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { DEFAULT_CHANNEL } from "@cafe/protocol";

/**
 * Round 90 (#319 v7 D1): the handful of primitives every store domain module shares. Splitting the
 * 2,600-line `Store` class one domain at a time (starting with `search.ts`) needs a place for the
 * database handle type and the row decoders; keeping them here avoids each module importing the
 * whole `Store` (and the cycle that would create).
 */

/** The synchronous SQLite handle the daemon uses (`node:sqlite`). */
export type SqliteDb = DatabaseSync;

/** Decode a Thread's metadata; a Thread written before channels existed is a default-channel Thread. */
export function threadMeta(raw: string): ThreadMeta {
  const meta = JSON.parse(raw) as ThreadMeta;
  return meta.channel === undefined ? { ...meta, channel: DEFAULT_CHANNEL } : meta;
}

/**
 * Round 92 (#319 v9): reuse prepared statements. `node:sqlite` compiles the SQL on every `prepare`
 * (~4 µs a statement, measured), and the append and metadata write paths prepare six to eight
 * statements per call. The cache is installed on the handle itself, so every module that shares the
 * handle (the `Store` composition root and each domain) benefits, and a test that wraps
 * `db.prepare` to record statements still sees every call.
 *
 * Safe because every use is a complete synchronous `run`/`get`/`all` (no `iterate()` is held open
 * across a second use of the same statement). Bounded: SQL with a variable-length `IN (...)` list
 * yields one text per length, so the least recently used entry is evicted past `max`.
 */
export function cacheStatements(db: DatabaseSync, max = 512): DatabaseSync {
  const compile = db.prepare.bind(db);
  const cache = new Map<string, StatementSync>();
  db.prepare = ((sql: string) => {
    let statement = cache.get(sql);
    if (statement === undefined) {
      statement = compile(sql);
      if (cache.size >= max) cache.delete(cache.keys().next().value!);
    } else {
      // Least recently used goes first (review M3): re-insert a hit so a burst of variable-length
      // `IN (...)` texts cannot push the hot statements out.
      cache.delete(sql);
    }
    cache.set(sql, statement);
    return statement;
  }) as DatabaseSync["prepare"];
  return db;
}

/**
 * Parse one journal line into an envelope, or `undefined` when the line is not an object with an
 * event. A journal can hold scalar lines (`null`, `42`) written by an old or broken writer; every
 * reader must skip them like a malformed line rather than crash on `env.event.type`.
 */
export function parseEnvelope(line: Buffer | string): ThreadEnvelope | undefined {
  let value: unknown;
  try {
    value = JSON.parse(typeof line === "string" ? line : line.toString("utf8"));
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const env = value as ThreadEnvelope;
  if (typeof env.eventId !== "string" || !env.event || typeof env.event !== "object") return undefined;
  return env;
}

/** Decode `events.json` rows, skipping any that are not envelopes. */
export function envelopesOf(rows: { json: string }[]): ThreadEnvelope[] {
  const out: ThreadEnvelope[] = [];
  for (const row of rows) {
    const env = parseEnvelope(row.json);
    if (env) out.push(env);
  }
  return out;
}
