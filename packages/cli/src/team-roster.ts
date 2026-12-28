import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isOrchestratorDuty, memberAccess, rosterDriftLines, type AccessMember, type AgentRecord, type MemberRunState, type RosterDrift, type TeamRestoreFailure, type TeamSpec, type TeamSyncRecovery } from "@cafe/protocol";
import { CAFE_FILE_NAME, CafeFileError, findCafeFile, readCafeFile } from "@cafe/protocol/cafe-file";
import { quoteShellArg, shellWord } from "@cafe/protocol/shell";
import { PlainCliError } from "./errors.ts";

export type LocalTeamRoster = NonNullable<ReturnType<typeof readCafeFile>["team"]>;

export interface TeamRosterDiscovery {
  rosterDir?: string;
  team?: LocalTeamRoster;
  ignored: string[];
  skipped: string[];
  /** #412: the nearest `.cafe` that is an agent identity (no team block), when no roster was found. */
  identity?: string;
  validationError?: CafeFileError;
}

/** Find the nearest readable team roster, retaining diagnostics for skipped local copies. */
export function discoverTeamRoster(start: string): TeamRosterDiscovery {
  let dir = resolve(start);
  const skipped: string[] = [];
  let identity: string | undefined;
  let validationError: CafeFileError | undefined;
  for (;;) {
    const file = join(dir, CAFE_FILE_NAME);
    // #283: only a regular file can be a roster. A directory named .cafe is Cafe's own data home
    // (~/.cafe) on every machine, not a broken roster the person should repair.
    if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
      const ignored: string[] = [];
      try {
        const doc = readCafeFile(file, { onIgnoredTuiAccess: (member) => ignored.push(member) });
        if (doc.team) return { rosterDir: dir, team: doc.team, ignored, skipped };
        // #412: a .cafe without a team block is an agent identity, valid as it is: not a broken
        // roster to repair. Keep looking upward; a roster above may still own this directory.
        identity ??= file;
      } catch (err) {
        skipped.push(err instanceof CafeFileError ? err.detail : (err as Error).message);
        if (!validationError && err instanceof CafeFileError) validationError = err;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return { ignored: [], skipped, ...(identity ? { identity } : {}), ...(validationError ? { validationError } : {}) };
    dir = parent;
  }
}

export function teamRosterNotFound(start: string, skipped: string[], validationError?: CafeFileError, identity?: string): Error {
  if (!skipped.length) return new PlainCliError("no_roster", `no team roster in this directory${identity ? ` (${identity} is an agent identity, not a team roster)` : ""}\nnext: cafe team status <team>, cafe team status --all, or --dir <roster directory>`);
  if (skipped.length === 1) return new PlainCliError("bad_request", `${skipped[0]}\nnext: fix the file in place, or pass --dir <roster directory>`, validationError?.issues);
  return new PlainCliError("bad_request", [
    `no readable team roster found from ${resolve(start)}; skipped .cafe candidate(s):`,
    ...skipped.map((item) => `  ${item}`),
    "next: repair one of these files, or pass --dir <authoritative roster directory>",
  ].join("\n"), validationError?.issues);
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
export function defaultAccessNotice(members: readonly AccessMember[], rosterDir?: string, desired?: ReadonlySet<string>): string | undefined {
  const writers: string[] = [];
  const shared: string[] = [];
  const ownTree: string[] = [];
  const selected = desired ? members.filter((member) => desired.has(member.name)) : members;
  for (const member of selected) {
    const resolved = memberAccess(member, members);
    if (resolved.why === "own-directory") writers.push(member.name);
    else if (resolved.why === "shared") {
      const other = members.find((m) => m.name === resolved.with);
      // #288: a nested git worktree is a directory of its own; only `access: write` is missing.
      if (rosterDir && other && nestedGitTree(rosterDir, other.dir, member.dir)) ownTree.push(member.name);
      else shared.push(`${member.name} (with ${resolved.with})`);
    }
  }
  const warnings = [...(rosterDir ? gitlinkWarnings(members, selected, rosterDir) : []), ...recordingObserverWarnings(members, selected)];
  if (!writers.length && !shared.length && !ownTree.length && !warnings.length) return undefined;
  return [
    ...(writers.length ? [`Can run commands and change files (default for a working member): ${writers.join(", ")}.`] : []),
    ...(shared.length ? [`Read-only by default because its directory is shared: ${shared.join(", ")}. Give it a directory of its own (for example a git worktree) to let it run commands.`] : []),
    // v4-27: a member whose own dir has `.git` already gets write by default; this is left only for a
    // `.git` in a directory between the two (the supervisor accepts it, the default cannot see it).
    ...(ownTree.length ? [`Read-only by default: ${ownTree.join(", ")} sits inside its own git repository one level up. Set access: write on it if that repository is its own.`] : []),
    ...warnings,
    ...(writers.length || shared.length || ownTree.length ? ["Set access: on a member to choose."] : []),
  ].join("\n");
}

/**
 * #288: `inner`, nested inside `outer` (both roster-relative), is the top of another git working
 * tree: a `.git` entry at `inner` or at a directory strictly between the two. The same rule the
 * daemon applies to write scopes; a plain nested directory is not one.
 */
export function nestedGitTree(rosterDir: string, outer: string | undefined, inner: string | undefined): boolean {
  const o = resolve(rosterDir, outer ?? ".");
  const i = resolve(rosterDir, inner ?? ".");
  const rel = relative(o, i);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  for (let dir = i; dir !== o && dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return true;
  }
  return false;
}

/**
 * #288: a writer's worktree nested inside another member's repository is invisible to that
 * repository only if it is ignored; otherwise `git add -A` there records it as a gitlink. Warn, do
 * not refuse: the CLI may run git, the daemon never does.
 */
function gitlinkWarnings(members: readonly AccessMember[], selected: readonly AccessMember[], rosterDir: string): string[] {
  const out: string[] = [];
  for (const member of selected) {
    if (memberAccess(member, members).access !== "write") continue;
    for (const other of members) {
      if (other.name === member.name || !nestedGitTree(rosterDir, other.dir, member.dir)) continue;
      const outer = resolve(rosterDir, other.dir ?? ".");
      const inner = resolve(rosterDir, member.dir ?? ".");
      const ignored = spawnSync("git", ["-C", outer, "check-ignore", "-q", inner], { stdio: "ignore", timeout: 5000 });
      // 1 = not ignored inside a repository; anything else (not a repo, no git) says nothing.
      if (ignored.status === 1) out.push(`warning: ${member.name}'s worktree ${member.dir} is inside ${other.name}'s repository and not ignored there; add it to .gitignore so \`git add -A\` in ${other.dir ?? "."} does not record it.`);
      break;
    }
  }
  return out;
}

/** v4-24: the `cafe team status` suffix for a headless member of a roster read from this Host's disk. */
export function memberAccessNote(member: AccessMember, members: readonly AccessMember[], runtime?: string): string {
  const resolved = memberAccess(member, members);
  if (resolved.access === "host-managed") return "";
  // v4-26 (#290): say whether `dir` is a boundary. codex/claude run in a workspace-write sandbox;
  // pi/omp tools act as the user anywhere.
  if (resolved.access === "write") return runtime === "codex" || runtime === "claude"
    ? " (can run commands and change files inside its directory)"
    : " (can run commands and change files; not confined to its directory)";
  return resolved.why === "shared" ? ` (read-only: cannot run commands, directory shared with ${resolved.with})` : " (read-only: cannot run commands)";
}

/** v4-26 (#290): wording in a description that promises a record (a lint on text the person wrote). */
const RECORDING = /\b(record|records|recording|ledger|write to|log to)\b|台账/i;

/**
 * v4-26 (#290): a read-only observer whose description says it records cannot write anything. Warn
 * once at start/sync with the step that makes it possible; never refuse, never change behaviour.
 */
function recordingObserverWarnings(members: readonly AccessMember[], selected: readonly AccessMember[]): string[] {
  const orchestrator = members.find((m) => isOrchestratorDuty(m.duty))?.name ?? "the orchestrator";
  return selected.flatMap((m) => {
    const description = (m as { description?: string }).description ?? "";
    if (!m.observer || memberAccess(m, members).access !== "read-only" || !RECORDING.test(description)) return [];
    return [`warning: ${m.name} is read-only, so it cannot record anything itself. To let it record, set access: write and give it a directory of its own (outside the team directory, or its own git worktree) with cafe team trust-path; otherwise it only reports to ${orchestrator}.`];
  });
}

export const unboundRosterDetail = "Pi or oh-my-pi sessions using a roster's name are not team members and receive no team Orders:";
export const unboundRosterNext = "use /cafe-team <name> in the session to get a launch command with member identity";

/** #341: match legacy registrations only to the same Host and actual .cafe file. */
export function unboundRosterMatcher(rosterDirs: readonly string[], host: string) {
  if (!host) return undefined;
  const namesByFile = new Map<string, string>();
  for (const dir of rosterDirs) {
    try {
      const file = realpathSync(join(dir, CAFE_FILE_NAME));
      if (namesByFile.has(file)) continue;
      const doc = readCafeFile(file);
      if (doc.team) namesByFile.set(file, doc.name);
    } catch { /* no readable roster at this directory */ }
  }
  if (!namesByFile.size) return undefined;
  const names = new Set(namesByFile.values());
  return (agents: readonly AgentRecord[]): Array<{ address: string; cwd: string }> => agents.flatMap((agent) => {
    if (agent.host !== host || agent.role !== "barista" || agent.team || agent.status === "offline" ||
        (agent.agent !== "pi" && agent.agent !== "omp") || !names.has(agent.name) || !agent.cwd) return [];
    try {
      const identityFile = findCafeFile(agent.cwd);
      return identityFile && namesByFile.get(realpathSync(identityFile)) === agent.name
        ? [{ address: agent.address, cwd: agent.cwd }] : [];
    } catch { return []; }
  });
}

/** v4-31: one of this Host's running teams (the last `cafe team sync`), from `/api/team-rosters`. */
export interface SyncedRoster {
  rosterDir: string;
  team?: string;
  channel?: string;
  agent?: string;
  members: TeamSpec["members"];
  desired?: string[];
  stopped?: string[];
  held?: string[];
  restoreFailures?: TeamRestoreFailure[];
  syncRecovery?: TeamSyncRecovery;
  run?: Record<string, MemberRunState>;
  file: RosterDrift;
}

/** Use trusted recovery instructions rather than copying a runtime exception into the CLI. */
export function teamRestoreNotes(roster: Pick<SyncedRoster, "rosterDir" | "team" | "restoreFailures" | "syncRecovery">): Array<{ detail: string; next: string }> {
  const dir = quoteShellArg(roster.rosterDir);
  const name = roster.team ?? roster.rosterDir;
  const syncCommand = `cafe team sync --dir ${dir}`;
  const explain = ({ code, blocker }: Omit<TeamRestoreFailure, "members">, recovery: "sync" | readonly string[]): [string, string] => {
    const target = blocker ? ` for ${blocker}` : "";
    const syncing = recovery === "sync";
    switch (code) {
      case "directory_unavailable": return [`a directory${target} is unavailable`, syncing
        ? `restore the directory, then run ${syncCommand}`
        : "restore the original directory, or use cafe team relocate if the roster moved"];
      case "directory_changed": return [`a committed write directory${target} changed`, `verify the current directory and roster, then run ${syncCommand}`];
      case "path_grant": return [`an external directory grant${target} is missing or stale`, `run cafe team paths ${dir}, then verify the declared directory before running cafe team trust-path${syncing ? `. After re-trusting, run ${syncCommand}` : ""}`];
      case "terminal_open": {
        // An unqualified start clears intentional stops for the entire roster.
        const retry = syncing ? syncCommand : recovery.length
          ? `cafe team start --dir ${dir} -- ${recovery.map(quoteShellArg).join(" ")}` : undefined;
        return [`${blocker ? `${blocker}'s terminal` : "a member's terminal"} is still open in a directory it no longer has`, `close that terminal${retry ? `, then run ${retry}` : ""}`];
      }
      default: return ["startup checks failed", `check the local Cafe daemon log for the cause${syncing ? `. After correcting it, run ${syncCommand}` : ""}`];
    }
  };
  const notes = (roster.restoreFailures ?? []).map((failure) => {
    const [reason, next] = explain(failure, failure.members);
    return { detail: `${name}: could not restore ${failure.members.join(", ")} because ${reason}`, next };
  });
  const sync = roster.syncRecovery;
  if (sync) {
    const affected = sync.members.length ? ` (${sync.members.join(", ")})` : "";
    const [reason, next] = sync.state === "waiting"
      ? ["Cafe cannot verify the old processes have exited", `after they exit, run ${syncCommand}`]
      : explain(sync.reason, "sync");
    notes.push({ detail: `${name}: could not finish an interrupted team sync${affected} because ${reason}`, next });
  }
  return notes;
}

const real = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };

/** v4-31: the running team kept for this roster directory, compared by realpath. */
export function syncedRosterAt(dir: string, synced: readonly SyncedRoster[]): SyncedRoster | undefined {
  const target = real(dir);
  return synced.find((r) => real(r.rosterDir) === target);
}

/**
 * v4-31 (#302): the synced roster whose copy the nearest `.cafe` is, if it is one: not itself a synced
 * root, strictly inside one, naming the same team and channel (or unreadable), with a `.git` entry from
 * it up to (not including) that root, as a git worktree or clone has. A nested real team is not a copy.
 */
export function copyOfSyncedRoot(found: { rosterDir: string; team?: { name?: string; channel?: string } }, synced: readonly SyncedRoster[]): SyncedRoster | undefined {
  const dir = real(found.rosterDir);
  if (syncedRosterAt(dir, synced)) return undefined;
  const inside = synced
    .map((r) => ({ r, root: real(r.rosterDir) }))
    .filter(({ root }) => { const rel = relative(root, dir); return !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); })
    .sort((a, b) => b.root.length - a.root.length);
  for (const { r, root } of inside) {
    if (found.team && (found.team.name !== r.team || found.team.channel !== r.channel)) continue;
    for (let d = dir; d !== root && d !== dirname(d); d = dirname(d)) {
      if (existsSync(join(d, ".git"))) return r;
    }
  }
  return undefined;
}

/**
 * #411: the one next step for a roster whose file differs from the running team: apply it with
 * `team sync`, or, when the roster directory is gone, remove the team (nothing can be synced).
 */
export function rosterDriftNext(rosterDir: string, drift: RosterDrift, team?: string): string {
  if (drift.dirGone) return `cafe team remove ${shellWord(team ?? rosterDir)} to clear it (other teams are not affected)`;
  // A file that is missing or has a mistake cannot be applied: sync would only refuse it.
  return drift.state !== "differs"
    ? `${drift.state === "missing" ? "restore" : "fix"} the file, then run cafe team sync --dir ${shellWord(rosterDir)}`
    : `cafe team sync --dir ${shellWord(rosterDir)} to apply the file (it stops members the file no longer names), or restore the file`;
}

/** v4-31 (#301): the block `team status` prints when the file and the running team differ. */
export function rosterDriftBlock(rosterDir: string, drift: RosterDrift, team?: string): string[] {
  const lines = rosterDriftLines(drift);
  if (!lines.length) return [];
  if (drift.dirGone) return [`the roster directory ${rosterDir} no longer exists, so its file cannot be applied; ${rosterDriftNext(rosterDir, drift, team)}`];
  const head = drift.state === "differs"
    ? "the .cafe file differs from the running team"
    : drift.state === "missing" ? "the running team's .cafe file is missing" : "the running team's .cafe file cannot be read";
  return [
    `${head} (a daemon restart keeps the running team; ${drift.state === "differs" ? `\`cafe team sync --dir ${shellWord(rosterDir)}\` applies the file` : rosterDriftNext(rosterDir, drift)}):`,
    ...(drift.state === "differs" ? lines.map((line) => `  ${line}`) : drift.state === "unreadable" ? [`  ${drift.error ?? ""}`] : []),
  ];
}
