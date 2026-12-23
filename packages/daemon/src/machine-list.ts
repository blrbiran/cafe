import type { DaemonRecord, HostIdentity } from "@cafe/protocol";
import type { CafeConfig } from "./config.ts";

/** What the hub keeps about a machine between runs (kv `machines`); whether it is online is not kept. */
export type SavedMachine = Pick<DaemonRecord, "displayName" | "aliases" | "legacyAliases" | "url" | "version" | "lastSeenAt">;

export function savedMachines(records: DaemonRecord[]): Record<string, SavedMachine> {
  return Object.fromEntries(records.map(({ host, displayName, aliases, legacyAliases, url, version, lastSeenAt }) =>
    [host, { displayName, aliases, legacyAliases, url, version, lastSeenAt }]));
}

/**
 * The machines a starting hub remembers, all offline until they connect (spec 2026-12-23 machine list).
 * Besides the saved list: members and `config.yml` entries of a Home that never saved one. A removed
 * machine is left out; a plaintext network does not check bindings, so there they say nothing.
 */
export function rememberedMachines(from: {
  self: string;
  tls: boolean;
  saved: Record<string, SavedMachine>;
  identities: HostIdentity[];
  config: Pick<CafeConfig, "knownDaemons" | "pinnedDaemons" | "hostNames">;
  seenAt(host: string): number | undefined;
}): DaemonRecord[] {
  const { saved, config, tls } = from;
  const members = new Map(tls ? from.identities.map((i) => [i.host, i] as const) : []);
  const hosts = new Set([saved, config.knownDaemons, config.pinnedDaemons, config.hostNames].flatMap((map) => Object.keys(map)).concat([...members.keys()]));
  return [...hosts].filter((host) => host !== from.self && members.get(host)?.state !== "revoked").map((host) => {
    const last = Object.hasOwn(saved, host) ? saved[host] : undefined;
    const names = config.hostNames[host];
    const url = config.pinnedDaemons[host] ?? config.knownDaemons[host] ?? last?.url ?? "";
    return {
      host,
      hostId: members.get(host)?.hostId ?? host,
      displayName: names?.displayName ?? last?.displayName ?? host,
      aliases: last?.aliases ?? names?.aliases ?? [],
      legacyAliases: last?.legacyAliases ?? names?.legacyAliases ?? [],
      // An address from before the network was encrypted is never used or shown (#92).
      url: tls && url.startsWith("ws://") ? "" : url,
      isRoot: false,
      online: false,
      lastSeenAt: Math.max(last?.lastSeenAt ?? 0, from.seenAt(host) ?? 0),
      ...(last?.version ? { version: last.version } : {}),
    };
  });
}
