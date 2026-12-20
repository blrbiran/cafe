// Dependency-free constants, so the web UI can import them without pulling in zod.
/**
 * One protocol per network (Round 169): every change the other side of a connection can observe
 * bumps it, and every connection (Host link, CLI/Web request, agent client) is refused on another one.
 * There is no feature negotiation inside a protocol.
 */
export const PROTOCOL_VERSION = 8;
export const DEFAULT_PORT = 4777;

export const PROTOCOL_UPGRADE_GUIDE = "docs/guides/operations.md#upgrading-across-protocol-versions";

/**
 * Protocol 2 (#319 v10 B1), protocol 3 (Round 97), protocol 4 (Round 98), protocol 5 (#319 v16, log shipping): the one CLI↔daemon version check. A daemon older than protocol 2
 * does not report `protocolVersion` in `/api/health`, which reads as protocol 1. `undefined` means
 * both sides speak the same protocol.
 */
export function protocolMismatch(h: { host?: string; version?: string; protocolVersion?: number }): string | undefined {
  const theirs = typeof h.protocolVersion === "number" ? h.protocolVersion : 1;
  if (theirs === PROTOCOL_VERSION) return undefined;
  return `protocol_mismatch: ${h.host ?? "this daemon"} (cafe ${h.version ?? "unknown"}) speaks protocol ${theirs}, but this cafe speaks protocol ${PROTOCOL_VERSION}. ` +
    `Choose one compatible Cafe release for all Hosts and coordinate the upgrade before restarting. See ${PROTOCOL_UPGRADE_GUIDE} in that release.`;
}

/** Distinct cafe versions among online Daemons; more than one means the network runs mixed releases. */
export function onlineVersions(daemons: { online: boolean; version?: string }[]): string[] {
  return [...new Set(daemons.filter((d) => d.online).map((d) => d.version ?? "?"))].sort();
}
