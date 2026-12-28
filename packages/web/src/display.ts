import type { AgentRecord, DaemonRecord } from "@cafe/protocol";
import { explicitAliases } from "@cafe/protocol/names";

export { agentAddressFormatter, explicitAliases, hostLabel } from "@cafe/protocol/names";

/** Alias-first for the Agent's own label; the stable Address is still used for routing and copying. */
export function agentLabel(a: AgentRecord, daemons: DaemonRecord[]): string {
  const aliases = explicitAliases(a.aliases, [a.name, a.host, a.displayName]);
  return aliases.at(-1) ?? a.displayName ?? a.name;
}

/** Aliases a person may remove (legacy names and the stable id are excluded). */
export function removableAgentAliases(a: AgentRecord): string[] {
  return explicitAliases(a.aliases, [a.name, a.host, a.displayName]);
}

export function removableHostAliases(d: DaemonRecord | undefined): string[] {
  return d ? explicitAliases(d.aliases, [d.host, d.displayName]) : [];
}

/**
 * #126/#578: a roster member is shown by name, with role and team as context. A member's Address is a
 * delivery detail, not something a person should read or copy from the Web; the CLI still takes an
 * explicit `--to <member>` when a person really needs to reach one directly.
 */
export function memberLabel(a: Pick<AgentRecord, "duty" | "member" | "name" | "team" | "teamChannel">): string | undefined {
  if (!a.member && !a.duty) return undefined;
  const name = a.member ?? a.name;
  return [name, a.duty !== name ? a.duty : undefined, a.team].filter(Boolean).join(" · ");
}
