import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { memberAccess, type AccessMember } from "@cafe/protocol";
import { CAFE_FILE_NAME, readCafeFile } from "@cafe/protocol/cafe-file";

export type LocalTeamRoster = NonNullable<ReturnType<typeof readCafeFile>["team"]>;

export interface TeamRosterDiscovery {
  rosterDir?: string;
  team?: LocalTeamRoster;
  ignored: string[];
  skipped: string[];
}

/** Find the nearest readable team roster, retaining diagnostics for skipped local copies. */
export function discoverTeamRoster(start: string): TeamRosterDiscovery {
  let dir = resolve(start);
  const skipped: string[] = [];
  for (;;) {
    const file = join(dir, CAFE_FILE_NAME);
    // #283: only a regular file can be a roster. A directory named .cafe is Cafe's own data home
    // (~/.cafe) on every machine, not a broken roster the person should repair.
    if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
      const ignored: string[] = [];
      try {
        const doc = readCafeFile(file, { onIgnoredTuiAccess: (member) => ignored.push(member) });
        if (doc.team) return { rosterDir: dir, team: doc.team, ignored, skipped };
        skipped.push(`${file}: no team block`);
      } catch (err) {
        skipped.push((err as Error).message);
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return { ignored: [], skipped };
    dir = parent;
  }
}

export function teamRosterNotFound(start: string, skipped: string[]): Error {
  if (!skipped.length) return new Error("no team roster in this directory. Use cafe team status <team> or cafe team status --all.");
  return new Error([
    `no readable team roster found from ${resolve(start)}; skipped .cafe candidate(s):`,
    ...skipped.map((item) => `  ${item}`),
    "next: repair one of these files, or pass --dir <authoritative roster directory>",
  ].join("\n"));
}

export function skippedTeamRosterWarning(rosterDir: string, skipped: string[]): string | undefined {
  return skipped.length
    ? `warning: ignored unusable .cafe candidate(s) while using ${join(rosterDir, CAFE_FILE_NAME)}:\n${skipped.map((item) => `  ${item}`).join("\n")}`
    : undefined;
}

/**
 * v4-24 (#282): which members got their access from the default, said once at `team start`/`sync`,
 * so a roster written before v4-24 shows what changed. Undefined when every member set `access`.
 */
export function defaultAccessNotice(members: readonly AccessMember[]): string | undefined {
  const writers: string[] = [];
  const shared: string[] = [];
  for (const member of members) {
    const resolved = memberAccess(member, members);
    if (resolved.why === "own-directory") writers.push(member.name);
    else if (resolved.why === "shared") shared.push(`${member.name} (with ${resolved.with})`);
  }
  if (!writers.length && !shared.length) return undefined;
  return [
    ...(writers.length ? [`Can run commands and change files (default for a working member): ${writers.join(", ")}.`] : []),
    ...(shared.length ? [`Read-only by default because its directory is shared: ${shared.join(", ")}. Give it a directory of its own (for example a git worktree) to let it run commands.`] : []),
    "Set access: on a member to choose.",
  ].join("\n");
}

/** v4-24: the `cafe team status` suffix for a headless member of a roster read from this Host's disk. */
export function memberAccessNote(member: AccessMember, members: readonly AccessMember[]): string {
  const resolved = memberAccess(member, members);
  if (resolved.access === "host-managed") return "";
  if (resolved.access === "write") return " (can run commands and change files)";
  return resolved.why === "shared" ? ` (read-only: cannot run commands, directory shared with ${resolved.with})` : " (read-only: cannot run commands)";
}
