import { createHash } from "node:crypto";
import type { TeamRecord } from "@cafe/protocol";

/**
 * Round 89 (#319 v6 P3 G1): where a roster lives and how it is persisted.
 *
 * Extracted from `daemon.ts` without changing behaviour: the same atomic write, the same content
 * hash, the same key shape, the same supersede rule. Round 98 (#319 v14 A) removed the roster CAS:
 * one Host writes a roster and its revision only grows, so `rosterSupersedes` is the whole rule.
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
