import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TeamRecord } from "@cafe/protocol";

/**
 * Round 89 (#319 v6 P3 G1): where a roster lives and how it is persisted.
 *
 * Extracted from `daemon.ts` without changing behaviour: the same atomic write, the same content
 * hash, the same key shape, the same supersede rule, the same CAS cursor. Two callers existed for
 * the write (the ordinary `team/upsert` path and the durable CAS path); they now share one function,
 * so a change to the fsync dance cannot apply to only one of them.
 */

/** The key a roster is stored under: Host, team and channel, slash-separated. */
export function rosterKey(rec: Pick<TeamRecord, "host" | "team" | "channel">): string {
  return `${rec.host}/${rec.team}/${rec.channel}`;
}

/** Content identity of a roster; an identical re-publish changes nothing (v4-13). */
export function teamContentHash(rec: Pick<TeamRecord, "team" | "channel" | "members" | "removed" | "authoritative">): string {
  const members = [...rec.members].sort((a, b) => a.name.localeCompare(b.name)).map((m) => JSON.stringify(m));
  return createHash("sha256").update([rec.team, rec.channel, rec.removed ? "removed" : "live", rec.authoritative ? "auth" : "derived", ...members].join("\n")).digest("hex").slice(0, 16);
}

/**
 * Write the whole roster file atomically: temp file, fsync the file, rename, then fsync the
 * directory. Without the directory fsync a crash right after the rename can lose the entry on some
 * filesystems, which is exactly the case a durable CAS is supposed to survive.
 */
export function persistRosterFile(path: string, records: TeamRecord[]): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(records, null, 2), { mode: 0o600, flush: true });
  const fileFd = openSync(tmp, "r");
  try { fsyncSync(fileFd); } finally { closeSync(fileFd); }
  renameSync(tmp, path);
  const directoryFd = openSync(dirname(path), "r");
  try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
}

/** Whether an incoming roster beats the stored one. Identical content or an older revision loses. */
export function rosterSupersedes(current: TeamRecord | undefined, incoming: TeamRecord, contentHash: string): boolean {
  // Identical content is a no-op: no revision bump, no roster note, no broadcast. This is what
  // makes `team start`/`team sync` idempotent and keeps a removed member from reappearing.
  if (current?.contentHash === contentHash && !incoming.removed) return false;
  // A strictly newer revision wins. Equal means a replay/retry: applying it again would only reopen
  // a window for a stale clock to overwrite a genuine update (v4-11 review).
  if (current?.revision !== undefined && incoming.revision !== undefined && current.revision >= incoming.revision) return false;
  return true;
}

/**
 * The comparable state of one roster root: its highest CAS revision, the content at it, and the
 * hash of the request that produced it. Two rosters at different keys can share a root (a rename),
 * so the root is the identity and the key is only where a row happens to sit.
 */
export function rosterCursor(records: Iterable<TeamRecord>, rosterRootId: string, ownerHostId: string): { revision: number; contentHash: string | null; requestHash: string | null } {
  let best: TeamRecord | undefined;
  for (const record of records) {
    if (record.rosterRootId !== rosterRootId || record.rosterOwnerHostId !== ownerHostId) continue;
    if (!best || (record.rosterCasRevision ?? 0) > (best.rosterCasRevision ?? 0)) best = record;
  }
  return { revision: best?.rosterCasRevision ?? 0, contentHash: best?.rosterCasContentHash ?? null, requestHash: best?.rosterCasRequestHash ?? null };
}

/** Drop the rosterOwner pins of a team that is (being) removed. Idempotent. */
export function releaseRosterPins(
  owners: Record<string, string>,
  host: string,
  teamName: string,
  channel?: string,
  only?: (dir: string) => boolean,
): { owners: Record<string, string>; released: number } {
  const next = { ...owners };
  let released = 0;
  for (const [key, dir] of Object.entries(owners)) {
    if (!key.startsWith(`${host}/${teamName}/`)) continue;
    if (channel !== undefined && key !== `${host}/${teamName}/${channel}`) continue;
    if (only && !only(dir)) continue;
    delete next[key];
    released++;
  }
  return { owners: next, released };
}

/**
 * The tombstone a CAS commit writes for a roster it replaces: members cleared, revision pinned to
 * the commit, and the content hash recomputed over the emptied roster.
 */
export function tombstoneOf(previous: TeamRecord, revision: number, extra: Partial<TeamRecord> = {}): TeamRecord {
  const base: TeamRecord = { ...previous, members: [], revision, removed: true, ...extra };
  return { ...base, contentHash: teamContentHash({ ...base, members: [], removed: true }) };
}
