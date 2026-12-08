import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

/**
 * Round 92 (#319 v9): the geometry of team members' write scopes — capture, overlap, separate git trees
 * and the fix to suggest. Pure; moved unchanged from `supervisor.ts`.
 */
export type WriteScope = { path: string; ancestors: string[] };

export function captureWriteScope(path: string): WriteScope {
  const ancestors: string[] = [];
  for (let dir = path; ; dir = dirname(dir)) {
    const { dev, ino } = statSync(dir, { bigint: true });
    ancestors.push(`${dev}:${ino}`);
    if (dirname(dir) === dir) break;
  }
  return { path, ancestors };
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
  const depth = child.ancestors.indexOf(parent.ancestors[0]!);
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
    const nested = (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)) || child.ancestors.includes(parent.ancestors[0]!);
    return nested && !separateGitTree(parent, child);
  };
  return contains(a, b) || contains(b, a);
}
