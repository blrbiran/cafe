// Dependency-free constants, so the web UI can import them without pulling in zod.
/**
 * One protocol per network (Round 169): every change the other side of a connection can observe
 * bumps it, and every connection (Host link, CLI/Web request, agent client) is refused on another one.
 * There is no feature negotiation inside a protocol.
 */
export const PROTOCOL_VERSION = 8;
export const DEFAULT_PORT = 4777;

export const PROTOCOL_UPGRADE_GUIDE = "docs/guides/operations.md#upgrading-across-protocol-versions";

/** Distinct cafe versions among online Daemons; more than one means the network runs mixed releases. */
export function onlineVersions(daemons: { online: boolean; version?: string }[]): string[] {
  return [...new Set(daemons.filter((d) => d.online).map((d) => d.version ?? "?"))].sort();
}
