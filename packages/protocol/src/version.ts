// Dependency-free constants, so the web UI can import them without pulling in zod.
export const PROTOCOL_VERSION = 3;
export const DEFAULT_PORT = 4777;

/**
 * Feature flags a Daemon advertises (v4-11 §7 named the idea; v4-12 adds the wire fields and the
 * mixed-release behaviour). An old peer omits the list; absent means none.
 */
export const FEATURES = ["teams", "channels", "escalate", "collect", "digests", "team-sessions", "team-child-view", "human-clarifications", "host-auth-v1", "caller-auth-v1", "team-roster-ack-v1", "assignment-relay-v1", "assignment-receipt-v1", "ordered-replication-v1"] as const;
export type Feature = (typeof FEATURES)[number];
/** Reserved for fixture-gated Host relay verification; these are not production promises. */
export const RESERVED_ASSIGNMENT_FEATURES = ["assignment-relay-v1", "assignment-receipt-v1"] as const;
/**
 * Recognized wire names that this build must not advertise, because the method behind them has no
 * handler yet. Empty as of Round 89: `ordered-replication-v1` gained its `thread/events-since`
 * handler and the pull loop, so both ends can now rely on positions instead of a time window.
 */
export const UNIMPLEMENTED_FEATURES = [] as const;
// Recognize reserved wire names without promising that their enforcement is enabled.
export const CURRENT_FEATURES: readonly Feature[] = FEATURES.filter((feature) => feature !== "caller-auth-v1" && feature !== "team-roster-ack-v1" &&
  !RESERVED_ASSIGNMENT_FEATURES.includes(feature as (typeof RESERVED_ASSIGNMENT_FEATURES)[number]) &&
  !UNIMPLEMENTED_FEATURES.includes(feature as (typeof UNIMPLEMENTED_FEATURES)[number]));

/**
 * Protocol 2 (#319 v10 B1), protocol 3 (Round 97): the one CLI/MCP↔daemon version check. A daemon older than protocol 2
 * does not report `protocolVersion` in `/api/health`, which reads as protocol 1. `undefined` means
 * both sides speak the same protocol.
 */
export function protocolMismatch(h: { host?: string; version?: string; protocolVersion?: number }): string | undefined {
  const theirs = typeof h.protocolVersion === "number" ? h.protocolVersion : 1;
  if (theirs === PROTOCOL_VERSION) return undefined;
  return `protocol_mismatch: ${h.host ?? "this daemon"} (cafe ${h.version ?? "unknown"}) speaks protocol ${theirs}, but this cafe speaks protocol ${PROTOCOL_VERSION}. ` +
    "Install the same cafe release on both sides: run npm i -g @blrbiran/cafe@latest on every Host, then cafe daemon restart (see \"Upgrading to protocol 3\" in the README).";
}

/** Features in `need` that `have` lacks (undefined/absent = none). */
export function missingFeatures(have: readonly string[] | undefined, need: readonly string[]): string[] {
  const set = new Set(have ?? []);
  return need.filter((f) => !set.has(f));
}

/** Distinct cafe versions among online Daemons; more than one means the network runs mixed releases. */
export function onlineVersions(daemons: { online: boolean; version?: string }[]): string[] {
  return [...new Set(daemons.filter((d) => d.online).map((d) => d.version ?? "?"))].sort();
}
