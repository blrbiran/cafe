import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// A stable inode for SQLite's OS-held write lock, independent of business transactions.
// In particular, never remove this file when releasing or recovering the lease.
export function acquireWriterLease(home: string): (() => void) | undefined {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = join(realpathSync(home), "daemon-lease.db");
  try {
    closeSync(openSync(file, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("daemon lease must be a regular, unshared file");
  const db = new DatabaseSync(file);
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    db.close();
    // Only SQLITE_BUSY is a competing lease. A malformed or inaccessible lock fails closed.
    if (typeof (error as { errcode?: unknown }).errcode === "number" && (((error as { errcode: number }).errcode & 0xff) === 5)) return undefined;
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    db.close();
    released = true;
  };
}
