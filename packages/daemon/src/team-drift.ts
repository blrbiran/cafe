import { existsSync } from "node:fs";
import { join } from "node:path";
import { memberAccess, sameJson, type RosterDrift, type TeamSpec } from "@cafe/protocol";
import { readCafeFile } from "@cafe/protocol/cafe-file";

type Member = TeamSpec["members"][number];

/** v4-31: the member fields a person can tell apart at a glance; a description is named, not quoted. */
const FIELDS = ["duty", "dutyAliases", "mode", "dir", "agent", "bin", "observer", "channels", "tags", "scope"] as const;

/**
 * #307: what a person wrote, compared as such. `gitTree` is computed from the disk when the file is
 * parsed (a worktree turning into its own git tree), not written, and member order is not a setting.
 */
function comparable(spec: TeamSpec, ignoreGitTree = false): TeamSpec {
  const members = ignoreGitTree ? spec.members.map(({ gitTree: _derived, ...member }) => member) : [...spec.members];
  return { ...spec, members: members.sort((a, b) => a.name.localeCompare(b.name)) };
}

const show = (value: unknown): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) return value.length ? value.join(",") : undefined;
  return String(value);
};

/**
 * v4-31 (#301): how the `.cafe` file on disk differs from the running team (the last sync). The file
 * never overrides the running team; this only says what a `cafe team sync` would change.
 */
export function rosterDrift(rosterDir: string, synced: TeamSpec): RosterDrift {
  let file: TeamSpec | undefined;
  try {
    file = readCafeFile(join(rosterDir, ".cafe")).team;
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT" || /ENOENT|no such file|file not found/i.test(String((error as Error).message));
    return missing
      ? { state: "missing", ...(existsSync(rosterDir) ? {} : { dirGone: true as const }), onlyInFile: [], onlyRunning: synced.members.map((m) => m.name), changed: [] }
      : { state: "unreadable", error: String((error as Error).message).slice(0, 300), onlyInFile: [], onlyRunning: [], changed: [] };
  }
  if (!file) return { state: "unreadable", error: "the .cafe file has no team block", onlyInFile: [], onlyRunning: [], changed: [] };
  if (sameJson(comparable(file), comparable(synced))) return { state: "matches", onlyInFile: [], onlyRunning: [], changed: [] };
  const running = new Map(synced.members.map((m) => [m.name, m]));
  const onDisk = new Map(file.members.map((m) => [m.name, m]));
  const onlyInFile = file.members.filter((m) => !running.has(m.name)).map((m) => m.name);
  const onlyRunning = synced.members.filter((m) => !onDisk.has(m.name)).map((m) => m.name);
  const changed: RosterDrift["changed"] = [];
  for (const [name, now] of running) {
    const next = onDisk.get(name);
    if (!next) continue;
    const fields: Array<{ field: string; running?: string; file?: string }> = [];
    const access = (m: Member, roster: Member[]) => memberAccess(m, roster).access;
    const a = access(now, synced.members);
    const b = access(next, file.members);
    if (a !== b) fields.push({ field: "access", running: a, file: b });
    for (const field of FIELDS) {
      const x = (field === "agent" ? now.agent ?? synced.agent : now[field as keyof Member]) as unknown;
      const y = (field === "agent" ? next.agent ?? file.agent : next[field as keyof Member]) as unknown;
      if (!sameJson(x ?? null, y ?? null)) fields.push({ field, ...(show(x) ? { running: show(x) } : {}), ...(show(y) ? { file: show(y) } : {}) });
    }
    if ((now.description ?? "").trim() !== (next.description ?? "").trim()) fields.push({ field: "description" });
    if (fields.length) changed.push({ member: name, fields });
  }
  const team: NonNullable<RosterDrift["team"]> = [];
  for (const field of ["name", "channel", "agent"] as const) {
    if ((synced[field] ?? null) !== (file[field] ?? null)) team.push({ field, ...(synced[field] ? { running: synced[field] } : {}), ...(file[field] ? { file: file[field] } : {}) });
  }
  // #307: a difference that none of the named fields shows is still said, never an empty list.
  if (!onlyInFile.length && !onlyRunning.length && !changed.length && !team.length) {
    // Raw gitTree changes are not drift, but any effective access change was recorded above.
    if (sameJson(comparable(file, true), comparable(synced, true))) return { state: "matches", onlyInFile, onlyRunning, changed };
    team.push({ field: "other settings" });
  }
  return { state: "differs", onlyInFile, onlyRunning, changed, ...(team.length ? { team } : {}) };
}
