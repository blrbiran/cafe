import type { AgentRecord, DaemonRecord, TeamRecord } from "./index.ts";

/** The durable and displayed identity of a roster. */
export function rosterKey({ host, team, channel }: Pick<TeamRecord, "host" | "team" | "channel">): string {
  return `${host}/${team}/${channel}`;
}

/** Index registry presence once by roster and member, keeping the first match in registry order. */
export function agentsByMember(agents: readonly AgentRecord[]): Map<string, Map<string, AgentRecord>> {
  const index = new Map<string, Map<string, AgentRecord>>();
  for (const r of agents) {
    if (!r.team || !r.teamChannel) continue;
    const key = rosterKey({ host: r.host, team: r.team, channel: r.teamChannel });
    let members = index.get(key);
    if (!members) index.set(key, (members = new Map()));
    const name = r.member ?? r.name;
    if (!members.has(name)) members.set(name, r);
  }
  return index;
}

/** A channel as lists print it (`#name`) names the channel `name`; the grammar is shared by CLI and daemon. */
export const CHANNEL_NAME_SOURCE = "[a-z0-9_-]{1,64}";
const CHANNEL_NAME = new RegExp(`^${CHANNEL_NAME_SOURCE}$`);
export function channelWithoutHash(raw: string): string {
  return raw.startsWith("#") ? raw.slice(1) : raw;
}
export function isChannelName(value: string): boolean {
  return CHANNEL_NAME.test(value);
}

/** The name a question is asked under (`--as`), the first part of `from.address`; `cafe inbox --as` finds it again. */
const CUSTOMER_NAME = /^[a-zA-Z0-9_.-]{1,64}$/;
export const CUSTOMER_NAME_RULE = "a customer name uses letters, digits, '.', '_' or '-', at most 64 characters";
export function isCustomerName(value: string): boolean {
  return CUSTOMER_NAME.test(value);
}

/**
 * Display names shared by the CLI and the Web (#319 v10 C8: both carried a copy). Type-only imports:
 * the Web bundles this without zod.
 */

/** User-added aliases only: names equal to the stable id / current label are legacy or redundant. */
export function explicitAliases(aliases: string[] | undefined, hide: Array<string | undefined>): string[] {
  const blocked = new Set(hide.filter(Boolean) as string[]);
  return (aliases ?? []).filter((a) => a && !blocked.has(a));
}

/** A Host ID is a ULID. */
export function isHostId(value: string): boolean {
  return /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(value);
}

/** Used by both `parseAddress` and the Host alias writer. Presentation names use no such grammar. */
export const ADDRESS_LABEL_SOURCE = "[a-zA-Z0-9_.-]+";
const ADDRESS_LABEL = new RegExp(`^${ADDRESS_LABEL_SOURCE}$`);
export function isAddressLabel(value: string): boolean {
  return ADDRESS_LABEL.test(value);
}

/**
 * Round 198 (#569): what an Agent is called across its sessions: its Address without the instance number
 * (`dev#2@mac` → `dev@mac`). An Agent ID is one session; a new one gets a new ID and maybe a new number.
 */
export function agentKey(address: string): string {
  return address.replace(/#\d+(?=@|$)/, "");
}

/** Round 198 (#569): the channel a person finds an Agent's work in, and where a question to it goes. */
export function workChannel(a: Pick<AgentRecord, "teamChannel" | "channels">): string {
  return a.teamChannel ?? a.channels?.[0] ?? "default";
}

/** The machine name a hostname gives: usable in an address and, label by label, in a certificate. */
export function hostSlug(hostname: string): string {
  return hostname.replace(/\.local$/, "").replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 60)
    .split(".").map((label) => label.replace(/^-+|-+$/g, "")).filter(Boolean).join(".") || "localhost";
}

export function isReservedHostLabel(d: Pick<DaemonRecord, "host" | "displayName" | "legacyAliases">, label: string): boolean {
  return d.host === label || d.displayName === label || (d.legacyAliases ?? []).includes(label);
}

export function hostUsesLabel(d: Pick<DaemonRecord, "host" | "displayName" | "aliases" | "legacyAliases">, label: string): boolean {
  return isReservedHostLabel(d, label) || d.aliases?.includes(label) === true;
}

/** A stable Host wins over any nickname. Ambiguous legacy names have no safe target. */
export function resolveHostLabel(label: string, daemons: DaemonRecord[]): string | undefined {
  let owner: string | undefined;
  let ambiguous = false;
  for (const d of daemons) {
    if (d.host === label) return d.host;
    if (!hostUsesLabel(d, label)) continue;
    if (owner !== undefined && owner !== d.host) ambiguous = true;
    owner = d.host;
  }
  return ambiguous ? undefined : owner;
}

function latestHostAlias(d: DaemonRecord | undefined, usable: (label: string) => boolean): string | undefined {
  return d?.aliases?.findLast((label) => !isReservedHostLabel(d, label) && usable(label));
}

/** Presentation only: a valid explicit alias, then the display name (which may contain spaces or Unicode). */
export function hostLabel(host: string, daemons: DaemonRecord[]): string {
  const d = daemons.find((x) => x.host === host);
  return latestHostAlias(d, isAddressLabel) ?? (d?.displayName || host);
}

function addressHostLabel(host: string, daemons: DaemonRecord[], stableHosts: ReadonlySet<string>): string {
  const d = daemons.find((x) => x.host === host);
  const usable = (label: string) => label !== host && !stableHosts.has(label) && isAddressLabel(label) && resolveHostLabel(label, daemons) === host;
  return latestHostAlias(d, usable) ?? (d?.displayName && usable(d.displayName) ? d.displayName : host);
}

function withAddressHost(a: AgentRecord, label: string): string {
  const at = a.address.indexOf("@");
  const namePart = at >= 0 ? a.address.slice(0, at) : a.name;
  return `${namePart}@${label}`;
}

/** Copyable `name#n@<label>` addresses using the stable Host keys known to the Agent list. */
export function agentAddressFormatter(daemons: DaemonRecord[], agents: readonly Pick<AgentRecord, "host">[]): (a: AgentRecord) => string {
  const stableHosts = new Set(agents.map((a) => a.host));
  const labels = new Map<string, string>();
  return (a) => {
    let label = labels.get(a.host);
    if (label === undefined) {
      label = addressHostLabel(a.host, daemons, stableHosts);
      labels.set(a.host, label);
    }
    return withAddressHost(a, label);
  };
}
