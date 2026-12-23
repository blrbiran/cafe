import type { DaemonRecord } from "@cafe/protocol";
import { isAddressLabel, isReservedHostLabel } from "@cafe/protocol/names";
import { RpcError } from "@cafe/protocol/peer";

export function normalizeHostDisplayName(value: string): string {
  const name = value.trim();
  if (!name) throw new RpcError("bad_request", "displayName must not be empty");
  if (/[@#]/.test(name)) throw new RpcError("bad_request", "displayName must not contain '@' or '#', which separate the parts of an address\nnext: choose a name without them");
  return name;
}

export function normalizeHostAlias(value: string): string {
  const alias = value.trim();
  if (!isAddressLabel(alias)) throw new RpcError("bad_request", "Host alias must use only ASCII letters, digits, '.', '_' or '-' and must not be empty");
  return alias;
}

export interface HostNameEdit {
  displayName?: string;
  aliases?: string[];
  removeAliases?: string[];
}

type HostNames = Pick<DaemonRecord, "host" | "displayName" | "aliases" | "legacyAliases">;

/** Prepare a name edit before touching live state or disk; accept existing malformed names on read. */
export function editHostNames(current: HostNames, edit: HostNameEdit, assertFree?: (label: string) => void) {
  const previous = current.displayName ?? current.host;
  const displayName = edit.displayName === undefined ? current.displayName : normalizeHostDisplayName(edit.displayName);
  const added = (edit.aliases ?? []).map(normalizeHostAlias);
  if (displayName !== undefined && displayName !== previous) assertFree?.(displayName);
  for (const alias of added) assertFree?.(alias);

  // Only a former routing label needs to remain an address after a rename.
  const legacyAliases = [...new Set([...(current.legacyAliases ?? []), ...(displayName !== undefined && previous !== displayName && isAddressLabel(previous) ? [previous] : [])])];
  const reserved = { host: current.host, displayName, legacyAliases };
  const removed = new Set((edit.removeAliases ?? []).map((value) => {
    // An old alias may contain blanks or punctuation, so try an exact match before trimming it.
    const alias = current.aliases.includes(value) ? value : value.trim();
    if (isAddressLabel(alias) && isReservedHostLabel(reserved, alias)) {
      throw new RpcError("bad_request", `'${alias}' is kept for routing and cannot be removed (only user-added aliases can)`);
    }
    if (!current.aliases.includes(alias)) throw new RpcError("bad_request", `'${alias}' is not an alias of this Host`);
    return alias;
  }));
  const aliases = [...new Set([...current.aliases, ...added])].filter((alias) => {
    // A current/legacy name already routes without an explicit alias. Send its removal to replicas too.
    if (isAddressLabel(alias) && isReservedHostLabel(reserved, alias)) removed.add(alias);
    return !removed.has(alias);
  });
  return { displayName, aliases, legacyAliases, removedAliases: [...removed] };
}
