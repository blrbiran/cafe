import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { ThreadMeta } from "@cafe/protocol";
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
 * yields one text per length, so the oldest entry is evicted past `max`.
 */
export function cacheStatements(db: DatabaseSync, max = 512): DatabaseSync {
  const compile = db.prepare.bind(db);
  const cache = new Map<string, StatementSync>();
  db.prepare = ((sql: string) => {
    let statement = cache.get(sql);
    if (statement === undefined) {
      statement = compile(sql);
      if (cache.size >= max) cache.delete(cache.keys().next().value!);
      cache.set(sql, statement);
    }
    return statement;
  }) as DatabaseSync["prepare"];
  return db;
}
