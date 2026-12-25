import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// A stable inode for SQLite's OS-held write lock, independent of business transactions.
// In particular, never remove this file when releasing or recovering the lease.
export function acquireWriterLease(home: string): (() => void) | undefined {
  return acquireSidecarLock(home, "daemon-lease.db", "daemon lease");
}

/** Open until released: a lock whose connection is garbage-collected is gone without a word. */
const heldLocks = new Set<DatabaseSync>();

export function acquireSidecarLock(home: string, name: string, description: string, waitMs = 0): (() => void) | undefined {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = join(realpathSync(home), name);
  try {
    closeSync(openSync(file, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`${description} must be a regular, unshared file`);
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout=${waitMs}`);
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    db.close();
    // Only SQLITE_BUSY is a competing lease. A malformed or inaccessible lock fails closed.
    if (typeof (error as { errcode?: unknown }).errcode === "number" && (((error as { errcode: number }).errcode & 0xff) === 5)) return undefined;
    throw error;
  }
  heldLocks.add(db);
  return () => {
    if (!heldLocks.has(db)) return;
    db.close();
    heldLocks.delete(db);
  };
}
