import type { DatabaseSync } from "node:sqlite";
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
