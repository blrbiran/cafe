import { statSync, type BigIntStats } from "node:fs";

/**
 * #335: which directory a team record means, across machine restarts. The boot-time device number
 * (`dev`) is never compared: macOS changes it on restart while the path and inode stay. The inode
 * decides, and the birth time too when both sides know it.
 *
 * Persisted ancestor strings keep their `dev:ino` form so an older release still reads them; the birth
 * times travel in a parallel array. This module is the only place that parses or compares them.
 */
export type DirIdentity = { ino: string; birth: string };

/**
 * A birth time Node can report but the platform did not record is zero or the ctime (Linux without
 * statx birth time); a directory's ctime changes with every entry, so treat both as unknown.
 */
export function birthOf(stat: BigIntStats): string {
  return stat.birthtimeNs > 0n && stat.birthtimeNs !== stat.ctimeNs ? String(stat.birthtimeNs) : "";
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
