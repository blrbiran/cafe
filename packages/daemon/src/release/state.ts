import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { writeAtomic } from "../proc/atomic.ts";

/**
 * The releases a Home runs (#27): `releases/<version>` trees, the `current` link and `update.json`.
 * Round 172 (A2): owned by the daemon package, read by the launcher, the daemon and the CLI. Part of the
 * cross-version contract (version.ts): an older release reads what a newer one wrote and vice versa.
 */

export interface UpdateLogEntry {
  at: number;
  /** `follow`: the hub's release. `trial`: a handover's start that failed and was recovered. */
  action: "apply" | "rollback" | "follow" | "trial";
  ok: boolean;
  from?: string;
  to?: string;
  error?: string;
}

/** Why a handover runs: what the log records and how a failure is held. */
export type HandoverReason = "apply" | "follow" | "rollback";

/**
 * Round 172: a handover in flight, written by the old image as its last step before `execve` (spec
 * §3.3) and read by the launcher (rule 1) and `daemon run` (§3.4).
 * - `handover`: the new image has not taken the writer lease yet.
 * - `running`: it holds the lease and is starting (a restore of `backup` is still safe).
 * - `networked`: a Host link completed: peers may hold its events, so no automatic restore.
 * - `stopped`: a person stopped it before it promoted itself (not a failure of the release).
 */
export interface Trial {
  to: string;
  from: string;
  /** The old code's own `bin/cafe.js`: what a failed trial `execve`s to run what ran before. */
  fromBin: string;
  /** The highest schema the old code opens: whether it can open the database the trial migrated. */
  fromSchema: number;
  pid: number;
  reason: HandoverReason;
  phase: "handover" | "running" | "networked" | "stopped";
  /** With `stopped`: the phase it was in when a person stopped it (decides a restore). */
  stoppedFrom?: "handover" | "running" | "networked";
  at: number;
  backup?: string;
  /** The `daemon run` options the old process ran with (`--root`, `--port <n>`). */
  options: string[];
}

/**
 * A hub release automatic follow skips: it failed here, a person rolled back from it, or it failed after
 * joining the network and was kept because only it opens the migrated database (`kept`).
 */
export interface Hold {
  version: string;
  reason: "failed" | "rolled_back" | "kept";
  at: number;
  error?: string;
}

export interface UpdateState {
  current?: string;
  lastGood?: string;
  /** The managed release that was healthy before the current successful apply. */
  previousGood?: string;
  pending?: string;
  /** The version a follow promoted: the launcher lets another build of it win (spec §3.1). */
  followed?: string;
  trial?: Trial;
  hold?: Hold;
  /** The installed cafe (npm or a checkout) that last started this Home's daemon, not a managed release. */
  install?: { version: string };
  /**
   * A rollback a person chose (code review M5): the launcher keeps running `to` over an install that is
   * newer, as long as the install is still the one that was there at the rollback (`install`). A new
   * install, follow or apply ends it.
   */
  pinned?: { to: string; install?: string };
  updatedAt: number;
  log: UpdateLogEntry[];
}

export const releasesDir = (home: string) => join(home, "releases");
export const currentLink = (home: string) => join(home, "current");
export const updateStateFile = (home: string) => join(home, "update.json");
/** Where the pre-update backup of the database for `to` lives (only when one was taken). */
const preUpdateBackup = (home: string, to: string) => join(home, "backups", `${to}-pre-update`);

export { TRIAL_DONE_ENV } from "@cafe/protocol/version";

export function readUpdateState(home: string): UpdateState {
  try {
    const s = JSON.parse(readFileSync(updateStateFile(home), "utf8")) as UpdateState;
    return { ...s, log: Array.isArray(s.log) ? s.log : [] };
  } catch {
    return { updatedAt: 0, log: [] };
  }
}

/** Atomic: a reader (the launcher of every command) never sees half a file. */
export function writeUpdateState(home: string, s: UpdateState): void {
  const clean = Object.fromEntries(Object.entries({ ...s, log: s.log.slice(-50) }).filter(([, v]) => v !== undefined));
  writeAtomic(updateStateFile(home), `${JSON.stringify(clean, null, 2)}\n`, true);
}

/** Read, change, write: one place for the read-modify-write of `update.json`. */
export function updateState(home: string, change: (s: UpdateState) => UpdateState): UpdateState {
  const next = { ...change(readUpdateState(home)), updatedAt: Date.now() };
  writeUpdateState(home, next);
  return next;
}

export function logEntry(state: UpdateState, e: UpdateLogEntry): UpdateLogEntry[] {
  return [...state.log, e].slice(-50);
}

/** Atomically point `current` at a release directory. */
export function switchCurrent(home: string, version: string): void {
  const target = join(releasesDir(home), version);
  if (!existsSync(target)) throw new Error(`release ${version} is not staged`);
  const tmp = join(home, `.current-${randomUUID()}`);
  symlinkSync(target, tmp, "dir");
  renameSync(tmp, currentLink(home));
}

export function currentTarget(home: string): string | undefined {
  try {
    return readlinkSync(currentLink(home));
  } catch {
    return undefined;
  }
}

/** The schema of a database file (`PRAGMA user_version`), or undefined when there is none. */
export function diskSchema(file: string): number | undefined {
  if (!existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Number(db.prepare("PRAGMA user_version").get()!.user_version);
  } finally {
    db.close();
  }
}

const DB_FILES = ["cafe.db", "cafe.db-wal", "cafe.db-shm"];

/**
 * #319 v17 §3.E: copy `cafe.db`, its WAL and SHM while no daemon writes them, before new code touches
 * the schema. Returns the directory, or throws when the copy is incomplete (half a backup is worse than
 * none). A Home with no `cafe.db` yet needs none. `from`: the release that wrote it.
 */
export function backUpDatabase(home: string, to: string, from?: string): string | undefined {
  const db = join(home, "cafe.db");
  if (!existsSync(db)) return undefined;
  const preferred = preUpdateBackup(home, to);
  mkdirSync(join(home, "backups"), { recursive: true });
  let dir = preferred;
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    // A retry after migration must never destroy the only pre-migration copy.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    dir = mkdtempSync(`${preferred}-`);
  }
  for (const name of DB_FILES) {
    const from = join(home, name);
    if (existsSync(from)) copyFileSync(from, join(dir, name));
  }
  for (const name of DB_FILES) {
    const from = join(home, name);
    if (existsSync(from) && statSync(join(dir, name)).size !== statSync(from).size) throw new Error(`backup_incomplete: ${name} was not copied whole to ${dir}`);
  }
  writeFileSync(join(dir, "backup.json"), `${JSON.stringify({ at: Date.now(), release: to, ...(from && from !== to ? { from } : {}), home }, null, 2)}\n`);
  return dir;
}

/**
 * The newest complete copy taken before an update to `to` that a release opening at most `ceiling` can use.
 * An update tried more than once left several; an older one would lose what was written between the tries.
 */
export function restorableBackup(home: string, to: string, ceiling: number): { dir: string; from?: string } | undefined {
  const base = join(home, "backups");
  if (!existsSync(base)) return undefined;
  let newest: { dir: string; at: number; from?: string } | undefined;
  for (const name of readdirSync(base)) {
    const dir = join(base, name);
    if (dir !== preUpdateBackup(home, to) && !dir.startsWith(`${preUpdateBackup(home, to)}-`)) continue;
    try {
      const { at, from } = JSON.parse(readFileSync(join(dir, "backup.json"), "utf8")) as { at: number; from?: string };
      if ((!newest || at > newest.at) && (diskSchema(join(dir, "cafe.db")) ?? Infinity) <= ceiling) newest = { dir, at, ...(from ? { from } : {}) };
    } catch { /* not a complete copy */ }
  }
  return newest;
}

/** Put a backup's files back in place (the caller holds the writer lease). Files the backup lacks are removed. */
export function restoreDatabase(home: string, backup: string): void {
  if (!existsSync(join(backup, "backup.json")) || !existsSync(join(backup, "cafe.db"))) throw new Error(`backup_incomplete: ${backup} is not a complete database backup`);
  for (const name of DB_FILES) {
    const from = join(backup, name);
    const to = join(home, name);
    if (existsSync(from)) {
      const tmp = `${to}.restore-${process.pid}`;
      copyFileSync(from, tmp);
      renameSync(tmp, to);
    } else if (existsSync(to)) {
      renameSync(to, `${to}.replaced-${Date.now()}`);
    }
  }
}
