import { statSync, type BigIntStats } from "node:fs";
import { homedir, tmpdir } from "node:os";

/**
 * #335: which directory a team record means, across machine restarts. The boot-time device number
 * (`dev`) is never compared: macOS changes it on restart while the path and inode stay. The inode
 * decides, and the birth time too when both sides know it.
 *
 * Persisted ancestor strings keep their `dev:ino` form so an older release still reads them; the birth
 * times travel in a parallel array. This module is the only place that parses or compares them.
 */
export type DirIdentity = { ino: string; birth: string };

let recorded: boolean | undefined;

/**
 * Whether this platform records birth times. Without `statx` (old Linux kernels, a sandbox that
 * blocks it) libuv reports every file's ctime as its birth time, which then moves with every entry
 * added to a directory, so it must not be compared. That cannot be told from one directory: a
 * directory just created has its real birth time equal to its ctime (CI found a recreated directory
 * on Linux taken for the old one because of that). Long-lived paths tell it once per process: where
 * birth times are recorded, at least one of them has changed since it was made.
 */
export function birthTimesRecorded(): boolean {
  if (recorded === undefined) {
    recorded = [tmpdir(), homedir(), "/", process.execPath].some((path) => {
      try {
        const stat = statSync(path, { bigint: true });
        return stat.birthtimeNs > 0n && stat.birthtimeNs !== stat.ctimeNs;
      } catch {
        return false;
      }
    });
  }
  return recorded;
}

/** A birth time the platform did not record (zero, or the ctime standing in for it) is unknown. */
export function birthOf(stat: BigIntStats, platformRecords = birthTimesRecorded()): string {
  return platformRecords && stat.birthtimeNs > 0n ? String(stat.birthtimeNs) : "";
}

export function captureDirIdentity(path: string): DirIdentity {
  const stat = statSync(path, { bigint: true });
  return { ino: String(stat.ino), birth: birthOf(stat) };
}

/** The persisted ancestor form (`dev:ino`); `dev` is kept only for older readers. */
export function ancestorKey(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}`;
}

/** The inode of a persisted ancestor string (`dev:ino`). */
export function inoOf(ancestor: string): string {
  const at = ancestor.lastIndexOf(":");
  return at < 0 ? ancestor : ancestor.slice(at + 1);
}

export function sameDir(a: DirIdentity, b: DirIdentity): boolean {
  return a.ino === b.ino && (!a.birth || !b.birth || a.birth === b.birth);
}

/** A write scope's identity at one ancestor level (0 is the directory itself). */
export function scopeIdentity(scope: { ancestors: readonly string[]; births?: readonly string[] }, index = 0): DirIdentity {
  return { ino: inoOf(scope.ancestors[index] ?? ""), birth: scope.births?.[index] ?? "" };
}
