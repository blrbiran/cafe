import type { AgentRecord, DaemonRecord } from "./index.ts";

/**
 * Display names shared by the CLI and the Web (#319 v10 C8: both carried a copy). Type-only imports:
 * the Web bundles this without zod.
 */

/** User-added aliases only: names equal to the stable id / current label are legacy or redundant. */
export function explicitAliases(aliases: string[] | undefined, hide: Array<string | undefined>): string[] {
  const blocked = new Set(hide.filter(Boolean) as string[]);
  return (aliases ?? []).filter((a) => a && !blocked.has(a));
}

/** Most recently added explicit alias, then the display name, then the stable id. */
export function hostLabel(host: string, daemons: DaemonRecord[]): string {
  const d = daemons.find((x) => x.host === host);
  if (!d) return host;
  const aliases = explicitAliases(d.aliases, [d.host, d.displayName]);
  return aliases.at(-1) ?? d.displayName ?? d.host ?? host;
}

/** `name#n@<host label>`: the stable name/ordinal with the Host's current display label. */
export function agentAddress(a: AgentRecord, daemons: DaemonRecord[]): string {
  const at = a.address.indexOf("@");
  const namePart = at >= 0 ? a.address.slice(0, at) : a.name;
  return `${namePart}@${hostLabel(a.host, daemons)}`;
}
