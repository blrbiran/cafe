import { randomUUID } from "node:crypto";
import type { DaemonState } from "./store/daemon-state.ts";
import { realpathSync, statSync, type BigIntStats } from "node:fs";
import { birthOf, sameDir, type DirIdentity } from "./teams/dir-identity.ts";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { memberAccess, sameJson, type AccessMember, type TeamRestoreFailure } from "@cafe/protocol";
import { readCafeFile } from "@cafe/protocol/cafe-file";

export class TeamPathError extends Error {
  readonly code: TeamRestoreFailure["code"];
  readonly member: string;

  constructor(code: TeamRestoreFailure["code"], member: string, message: string) {
    super(message);
    this.code = code;
    this.member = member;
  }
}

export type PathGrantState = "active" | "stale" | "revoked" | "revoked-pending";
export interface PathGrant {
  grantId: string;
  rosterRoot: string;
  team: string;
  member: string;
  target: string;
  /** Written for older releases only; never compared (#335). */
  dev: number;
  ino: number;
  /** #335: birth time in ns when the platform records one. */
  birth?: string;
  state: PathGrantState;
  createdAt: string;
}
export interface ResolvedMemberPath {
  rosterRoot: string;
  realPath: string;
  dev: number;
  ino: number;
  insideRoot: boolean;
}
export interface RevokedPathGrant extends PathGrant { state: "revoked"; }

/**
 * Round 96 (#319 v12 §3): grants live in the daemon's database (`state_team_path_grants`, in
 * creation order); `team-path-grants.json` is migrated once at the daemon's start
 * (`state-files.ts`). Every change commits before the caller acts on it.
 */
export interface PathGrantStore {
  readonly state: DaemonState;
  durably<T>(fn: () => T): T;
}
function safeInput(memberDir: string): void {
  if (typeof memberDir !== "string" || memberDir.length === 0) throw new Error("member directory path must not be empty");
  if (memberDir.includes("\0")) throw new Error("member directory path contains NUL");
  if (isAbsolute(memberDir) || /^[a-zA-Z]:[\\/]/.test(memberDir) || memberDir.startsWith("\\")) {
    throw new Error("member directory path must be relative to the roster root");
  }
}
function canonicalRoot(rosterRoot: string): string {
  try { return realpathSync(resolve(rosterRoot)); }
  catch { throw new Error(`roster root does not exist: ${rosterRoot}`); }
}

/** Resolve existing path components while retaining a missing tail for stale owner lookups. */
export function canonicalPathOrMissing(path: string): string {
  let cursor = resolve(path);
  const suffix: string[] = [];
  for (;;) {
    try { return resolve(realpathSync(cursor), ...suffix); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = dirname(cursor);
      if (parent === cursor) return resolve(path);
      suffix.unshift(basename(cursor));
      cursor = parent;
    }
  }
}
function requireSeparator(): string { return process.platform === "win32" ? "\\" : "/"; }

/**
 * #417: what a grant authorizes, and so its identity: a member's directory under one roster root (a
 * roster root declares one team). `validateMemberPath` matches on this, so trust and revoke do too.
 */
function sameGrantKey(a: Pick<PathGrant, "rosterRoot" | "member" | "target">, b: Pick<PathGrant, "rosterRoot" | "member" | "target">): boolean {
  return a.rosterRoot === b.rosterRoot && a.member === b.member && a.target === b.target;
}

function readRaw(store: PathGrantStore): PathGrant[] {
  store.state.check("team-path-grants.json");
  return store.state.list<PathGrant>("team_path_grants");
}
function save(store: PathGrantStore, grants: PathGrant[]): void {
  store.durably(() => store.state.replaceList("team_path_grants", grants));
}
/**
 * #335: the same directory as when it was trusted. `dev` is stored for older releases but never
 * compared (macOS changes it on restart); the inode decides, and the birth time when both know it.
 */
function grantIdentity(grant: PathGrant): DirIdentity {
  return { ino: String(grant.ino), birth: grant.birth ?? "" };
}
function liveIdentity(stat: BigIntStats): DirIdentity {
  return { ino: String(Number(stat.ino)), birth: birthOf(stat) };
}
function grantState(grant: PathGrant): PathGrantState {
  if (grant.state === "revoked" || grant.state === "revoked-pending") return grant.state;
  try {
    const target = realpathSync(grant.target);
    return target === grant.target && sameDir(grantIdentity(grant), liveIdentity(statSync(target, { bigint: true }))) ? "active" : "stale";
  } catch { return "stale"; }
}

export function trustMemberPath(store: PathGrantStore, rosterRoot: string, team: string, member: string, memberDir: string): { grantId: string; realPath: string } {
  safeInput(memberDir);
  const root = canonicalRoot(rosterRoot);
  let realPath: string;
  try { realPath = realpathSync(resolve(root, memberDir)); }
  catch { throw new Error(`member target must exist before it can be trusted: ${memberDir}`); }
  const stat = statSync(realPath, { bigint: true });
  if (!stat.isDirectory()) throw new Error(`member target is not a directory: ${memberDir}`);
  if (realPath === root || realPath.startsWith(root + requireSeparator())) throw new Error("path grants are only needed for directories outside the roster root");
  const document = readCafeFile(join(root, ".cafe"));
  const declaredTeam = document.team;
  const declaredMember = declaredTeam?.members.find((entry) => entry.name === member);
  if (!declaredTeam || (declaredTeam.name ?? document.name) !== team || !declaredMember) throw new Error(`member '${member}' is not declared in team '${team}' at ${root}`);
  let declaredTarget: string;
  try { declaredTarget = realpathSync(resolve(root, declaredMember.dir)); }
  catch { throw new Error(`declared member directory does not exist: ${declaredMember.dir}`); }
  if (declaredTarget !== realPath) throw new Error(`path grant target does not match member '${member}' current declared directory`);
  const grants = readRaw(store);
  const live = liveIdentity(stat);
  const key = { rosterRoot: root, member, target: realPath };
  const existing = grants.find((g) => sameGrantKey(g, key) && grantState(g) === "active");
  if (existing) {
    // #417: one active grant per key. Duplicates an older release wrote fold into this one; a grant
    // written before birth times were kept gains one on this explicit write path.
    const kept = grants.filter((g) => g === existing || !sameGrantKey(g, key) || grantState(g) !== "active")
      .map((g) => g === existing ? { ...g, team, ...(!g.birth && live.birth ? { birth: live.birth } : {}) } : g);
    if (kept.length !== grants.length || existing.team !== team || (!existing.birth && live.birth)) save(store, kept);
    return { grantId: existing.grantId, realPath };
  }
  const grant: PathGrant = { grantId: randomUUID(), rosterRoot: root, team, member, target: realPath, dev: Number(stat.dev), ino: Number(stat.ino),
    ...(live.birth ? { birth: live.birth } : {}), state: "active", createdAt: new Date().toISOString() };
  save(store, [...grants, grant]);
  return { grantId: grant.grantId, realPath };
}

export function validateMemberPath(store: PathGrantStore, rosterRoot: string, member: string, memberDir: string): ResolvedMemberPath {
  safeInput(memberDir);
  const root = canonicalRoot(rosterRoot);
  let realPath: string;
  try { realPath = realpathSync(resolve(root, memberDir)); }
  catch { throw new TeamPathError("directory_unavailable", member, `member directory does not exist or cannot be resolved: ${memberDir}`); }
  const stat = statSync(realPath, { bigint: true });
  if (!stat.isDirectory()) throw new TeamPathError("directory_unavailable", member, `member path is not a directory: ${memberDir}`);
  const insideRoot = realPath === root || realPath.startsWith(root + requireSeparator());
  if (!insideRoot) {
    const live = liveIdentity(stat);
    const matching = readRaw(store).filter((g) => g.rosterRoot === root && g.member === member && g.target === realPath);
    const granted = matching.some((g) => g.state === "active" && sameDir(grantIdentity(g), live));
    if (!granted) {
      const stale = matching.findLast((g) => g.state === "active" || g.state === "stale");
      const args = [root, member, realPath].map((arg) => `'${arg.replaceAll("'", "'\"'\"'")}'`).join(" ");
      const next = `next: if .cafe still declares this directory, verify it and run cafe team trust-path -- ${args}; otherwise review the roster change before running cafe team sync`;
      if (stale) {
        const reason = grantIdentity(stale).ino !== live.ino ? "directory inode changed" : "the directory was replaced";
        throw new TeamPathError("path_grant", member, `stale local grant for ${member} at ${realPath} (${reason}); ${next}`);
      }
      throw new TeamPathError("path_grant", member, `external member path requires an exact local grant for ${member}: ${realPath}; ${next}`);
    }
  }
  return { rosterRoot: root, realPath, dev: Number(stat.dev), ino: Number(stat.ino), insideRoot };
}

export function readPathGrants(store: PathGrantStore): PathGrant[] {
  return readRaw(store).map((grant) => ({ ...grant, state: grantState(grant) }));
}

export function revokeMemberPath(store: PathGrantStore, grantId: string): RevokedPathGrant;
export function revokeMemberPath(store: PathGrantStore, grantId: string, state: "revoked" | "revoked-pending"): PathGrant;
export function revokeMemberPath(store: PathGrantStore, grantId: string, state: "revoked" | "revoked-pending" = "revoked"): PathGrant {
  const grants = readRaw(store);
  const grant = grants.find((g) => g.grantId === grantId);
  if (!grant) throw new Error(`unknown path grant '${grantId}'`);
  // #417: revoking a grant revokes access, so every grant of the same key goes with it (an older
  // duplicate must not keep authorizing what the person just revoked).
  let changed = false;
  for (const g of grants) {
    if ((g === grant || (sameGrantKey(g, grant) && g.state !== "revoked")) && g.state !== state) { g.state = state; changed = true; }
  }
  if (changed) save(store, grants);
  return { ...grant };
}

/**
 * v4-24: a member's effective access, judged against its FULL roster (a working member with a
 * directory of its own defaults to write; see `memberAccess`). Pass the whole roster even when only
 * a subset is being started, or a shared directory would go unnoticed.
 */
export function effectiveMemberAccess(member: AccessMember, roster: readonly AccessMember[]): "read-only" | "write" | "host-managed" {
  if ((member.mode ?? "headless") === "tui") {
    if (member.access !== undefined) throw new Error("TUI member access cannot be set; Cafe cannot restrict tools inside a user-owned terminal");
    return "host-managed";
  }
  return memberAccess(member, roster.some((m) => m.name === member.name) ? roster : [...roster, member]).access;
}

/**
 * v4-24: the access the roster DECLARES, normalized as before v4-24 (`access ?? read-only`). The launch
 * hash uses it, so an upgrade that only changes the default is not mistaken for an edited roster.
 */
export function declaredMemberAccess(member: AccessMember): "read-only" | "write" | "host-managed" {
  return (member.mode ?? "headless") === "tui" ? "host-managed" : member.access ?? "read-only";
}

/**
 * Whether the roster file still says what was saved (r48). Key order does not count: a parsed `.cafe`
 * and a TeamSpec order `name` differently, and a byte-for-byte compare kept every daemon restart from
 * respawning the team's headless members ("roster changed since the last sync").
 */
export function rosterFileMatches(rosterDir: string, saved: unknown): boolean {
  const current = readCafeFile(join(rosterDir, ".cafe")).team;
  return current !== undefined && sameJson(current, saved);
}
