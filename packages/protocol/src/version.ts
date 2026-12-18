// Dependency-free constants, so the web UI can import them without pulling in zod.
export const PROTOCOL_VERSION = 7;
export const DEFAULT_PORT = 4777;

export const PROTOCOL_UPGRADE_GUIDE = "docs/guides/operations.md#upgrading-across-protocol-versions";

/**
 * Feature flags a Daemon advertises (v4-11 §7 named the idea; v4-12 adds the wire fields and the
 * mixed-release behaviour). An old peer omits the list; absent means none.
 */
export const FEATURES = ["teams", "channels", "escalate", "collect", "digests", "team-sessions", "team-child-view", "human-clarifications", "host-auth-v1", "caller-auth-v1", "local-collection-v1", "explicit-defer-v1", "order-start"] as const;
export type Feature = (typeof FEATURES)[number];
/**
 * Daemon capabilities shipped in this build. Local collection awaits the installed-package gate.
 * `explicit-defer-v1` uses a separate Agent method. The client checks the advertised feature
 * before calling it, and journal readers can handle the result marker as an optional field.
 */
export const CURRENT_FEATURES: readonly Feature[] = FEATURES.filter((feature) => feature !== "caller-auth-v1" && feature !== "local-collection-v1");

/**
 * Protocol 2 (#319 v10 B1), protocol 3 (Round 97), protocol 4 (Round 98), protocol 5 (#319 v16, log shipping): the one CLI/MCP↔daemon version check. A daemon older than protocol 2
 * does not report `protocolVersion` in `/api/health`, which reads as protocol 1. `undefined` means
 * both sides speak the same protocol.
 */
export function protocolMismatch(h: { host?: string; version?: string; protocolVersion?: number }): string | undefined {
  const theirs = typeof h.protocolVersion === "number" ? h.protocolVersion : 1;
  if (theirs === PROTOCOL_VERSION) return undefined;
  return `protocol_mismatch: ${h.host ?? "this daemon"} (cafe ${h.version ?? "unknown"}) speaks protocol ${theirs}, but this cafe speaks protocol ${PROTOCOL_VERSION}. ` +
    `Choose one compatible Cafe release for all Hosts and coordinate the upgrade before restarting. See ${PROTOCOL_UPGRADE_GUIDE} in that release.`;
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
