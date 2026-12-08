import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalJson, type TeamRecord, type TeamRosterAckRequest, type TeamRosterAckResult } from "@cafe/protocol";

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

/** What a Root-side roster CAS decides, before anything is written (#319 v9 Teams). */
export type RosterAckPlan =
  | { kind: "answer"; result: TeamRosterAckResult }
  | { kind: "invalid"; message: string }
  | { kind: "commit"; next: Map<string, TeamRecord>; changed: Array<{ previous?: TeamRecord; next: TeamRecord }>; result: TeamRosterAckResult };

/**
 * The Root's durable compare-and-swap for one authenticated Host's roster, as a pure decision over
 * the stored records. `host`/`ownerHostId` come from the authenticated connection, never from the
 * request. A replay of the committed request answers `ack`; a moved base or an occupied destination
 * answers `conflict`; otherwise the complete upsert+tombstone set is returned for the caller to
 * persist before it replaces its records (the caller never mutates `records` in place).
 */
export function planRosterAck(records: ReadonlyMap<string, TeamRecord>, request: TeamRosterAckRequest, host: string, ownerHostId: string): RosterAckPlan {
  const ids = { rosterRootId: request.rosterRootId };
  const owned = [...records.values()].filter((record) => record.rosterRootId === request.rosterRootId && record.rosterOwnerHostId === ownerHostId);
  const cursor = rosterCursor(records.values(), request.rosterRootId, ownerHostId);
  const requestHash = createHash("sha256").update(canonicalJson(request)).digest("hex");
  // The same request replayed (a retry whose answer was lost) is an ack, not a second commit.
  if (cursor.revision === request.revision && cursor.contentHash === request.contentHash && cursor.requestHash === requestHash) {
    return { kind: "answer", result: { status: "ack", ...ids, revision: request.revision, contentHash: request.contentHash } };
  }
  const occupied = records.get(rosterKey(request.roster));
  if (occupied?.rosterRootId && occupied.rosterRootId !== request.rosterRootId) {
    return { kind: "answer", result: { status: "conflict", reason: "destination_owned", ...ids, revision: cursor.revision, contentHash: cursor.contentHash } };
  }
  if (cursor.revision !== request.baseRevision || cursor.contentHash !== request.baseContentHash || request.revision !== request.baseRevision + 1) {
    return { kind: "answer", result: { status: "conflict", reason: "stale_base", ...ids, revision: cursor.revision, contentHash: cursor.contentHash } };
  }

  const cas = { rosterCasRevision: request.revision, rosterCasContentHash: request.contentHash, rosterCasRequestHash: requestHash };
  const next = new Map(records);
  const changed: Array<{ previous?: TeamRecord; next: TeamRecord }> = [];
  const tombstone = (previous: TeamRecord): TeamRecord => tombstoneOf(previous, request.revision, { rosterOwnerHostId: ownerHostId, ...cas });
  for (const previous of owned) {
    const renamed = !request.roster.removed && !previous.removed &&
      (previous.team !== request.roster.team || previous.channel !== request.roster.channel);
    if (!renamed) continue;
    const removed = tombstone(previous);
    next.set(rosterKey(removed), removed);
    changed.push({ previous, next: removed });
  }
  for (const requestedTombstone of request.tombstones) {
    const key = rosterKey(requestedTombstone);
    const previous = owned.find((record) => rosterKey(record) === key) ?? records.get(key);
    if (!previous || previous.host !== host || (previous.rosterRootId && previous.rosterRootId !== request.rosterRootId) ||
        (previous.rosterOwnerHostId && previous.rosterOwnerHostId !== ownerHostId)) {
      return { kind: "invalid", message: "a roster tombstone must refer to a record owned by this authenticated Host and rosterRootId" };
    }
    const removed = tombstone({ ...previous, rosterRootId: request.rosterRootId });
    next.set(rosterKey(removed), removed);
    changed.push({ previous, next: removed });
  }
  const priorAtKey = next.get(rosterKey(request.roster));
  const committed: TeamRecord = { ...request.roster, rosterOwnerHostId: ownerHostId, contentHash: request.contentHash, revision: request.revision, ...cas };
  next.set(rosterKey(committed), committed);
  changed.push({ previous: priorAtKey, next: committed });
  // Every row of this root carries the new cursor, so `rosterCursor` finds it whichever row wins.
  for (const [key, record] of next) {
    if (record.rosterRootId !== request.rosterRootId || record.rosterOwnerHostId !== ownerHostId) continue;
    next.set(key, { ...record, ...cas });
  }
  return { kind: "commit", next, changed, result: { status: "ack", ...ids, revision: request.revision, contentHash: request.contentHash } };
}
