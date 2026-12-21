import type { FollowController } from "./follow.ts";
import type { Handover } from "./handover.ts";
import { readUpdateState, type Hold } from "./state.ts";

/** `/api/health` `update` (spec §3.8): informational, never part of the cross-version contract. */
export interface UpdateHealth {
  /** A handover in this process: waiting for a quiet moment or the maintenance lock, or switching. */
  updating?: { to: string; state: "waiting" | "committing"; why?: "busy" | "maintenance"; since?: number };
  /** A release automatic follow skips. */
  hold?: Hold;
  /** The hub's release, from the last check. */
  hub?: { version: string; protocolVersion: number };
  /** Why this machine cannot follow its hub by itself (with the next step). */
  blocked?: string;
  /** The last failed check, when it is retrying by itself. */
  lastError?: { at: number; error: string };
  /** A terminal session refused in the last 10 minutes for running an older cafe. */
  staleSession?: { at: number; version?: string };
}

const SESSION_WINDOW_MS = 10 * 60_000;

/** The block, or undefined when there is nothing to say (one small file read). */
export function updateHealth(home: string, handover: Handover | undefined, follow: FollowController | undefined, refusedSession?: { at: number; version?: string }): UpdateHealth | undefined {
  const status = handover?.status;
  const hold = readUpdateState(home).hold;
  const blocked = follow?.blockedReason && follow.blockedReason !== "this machine does not use a hub" ? follow.blockedReason : undefined;
  const out: UpdateHealth = {
    ...(status?.state === "waiting" ? { updating: { to: status.to, state: "waiting" as const, why: status.why, since: status.since } } : {}),
    ...(status?.state === "committing" ? { updating: { to: status.to, state: "committing" as const } } : {}),
    ...(hold ? { hold } : {}),
    ...(follow?.hub ? { hub: { version: follow.hub.version, protocolVersion: follow.hub.protocolVersion } } : {}),
    ...(blocked ? { blocked } : {}),
    ...(follow?.lastError ? { lastError: follow.lastError } : {}),
    ...(refusedSession && Date.now() - refusedSession.at < SESSION_WINDOW_MS ? { staleSession: refusedSession } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}
