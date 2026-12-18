import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { ancestorKey, birthOf, sameDir, scopeIdentity } from "./dir-identity.ts";

/**
 * Round 92 (#319 v9): the geometry of team members' write scopes — capture, overlap, separate git trees
 * and the fix to suggest. Pure; moved unchanged from `supervisor.ts`.
 */
/** `ancestors` are `dev:ino` strings (older releases read them); `births` runs parallel (#335). */
export type WriteScope = { path: string; ancestors: string[]; births?: string[] };

export function captureWriteScope(path: string): WriteScope {
  const ancestors: string[] = [];
  const births: string[] = [];
  for (let dir = path; ; dir = dirname(dir)) {
    const stat = statSync(dir, { bigint: true });
    ancestors.push(ancestorKey(stat));
    births.push(birthOf(stat));
    if (dirname(dir) === dir) break;
  }
  return { path, ancestors, births };
}

/** #335: the same directory as when the scope was captured (never by device number). */
export function sameWriteDirectory(before: WriteScope, after: WriteScope): boolean {
  return before.path === after.path && sameDir(scopeIdentity(before), scopeIdentity(after));
}

/** Where `parent`'s directory appears among `child`'s ancestors (0: the same directory), or -1. */
export function ancestorIndex(child: WriteScope, parent: WriteScope): number {
  const target = scopeIdentity(parent);
  return child.ancestors.findIndex((_, i) => sameDir(scopeIdentity(child, i), target));
}

/** v4-24: the one-line fix for a refused writer (a TUI member's access cannot be set). */
export function overlapFix(member: { name: string; mode?: string; dir?: string; observer?: boolean }, team?: string): string {
  if (member.mode === "tui") return "";
  // v4-26 (#290): an observer only needs somewhere to keep its notes, not a checkout.
  if (member.observer) {
    const notes = `../${team ?? "team"}-notes`;
    return `; an observer that records needs a directory of its own: for example dir: ${notes}, then cafe team trust-path . ${member.name} ${notes} — or set access: read-only on ${member.name}`;
  }
  // #288: a git worktree is a directory of its own even inside the team directory; say how to make one.
  const dir = member.dir && member.dir !== "." ? member.dir : `worktrees/${member.name}`;
  return `; give ${member.name} a directory of its own — a git worktree works, also inside the team directory (git worktree add ${dir}) — or set access: read-only on ${member.name}`;
}

/**
 * #288: whether `child`, nested inside `parent`, is the top of another git working tree. Two writers
 * collide on files, the index and HEAD; a separate worktree (or repository) has all three of its own,
 * however its path is nested. A `.git` entry (file for a worktree, directory for a clone) at the
 * child or at any directory strictly between it and the parent marks that boundary. A plain nested
 * directory has none and still overlaps. Only `existsSync` checks: the daemon never runs git here.
 */
export function separateGitTree(parent: WriteScope, child: WriteScope): boolean {
  const depth = ancestorIndex(child, parent);
  if (depth <= 0) return false;
  let dir = child.path;
  for (let i = 0; i < depth; i++, dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return true;
  }
  return false;
}

export function writeScopesOverlap(a: WriteScope, b: WriteScope): boolean {
  const contains = (parent: WriteScope, child: WriteScope) => {
    const path = relative(parent.path, child.path);
    const nested = (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)) || ancestorIndex(child, parent) >= 0;
    return nested && !separateGitTree(parent, child);
  };
  return contains(a, b) || contains(b, a);
}
