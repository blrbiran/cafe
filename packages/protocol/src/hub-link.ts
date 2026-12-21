/** #428: the hub answered this machine and said no (revoked, re-keyed, wrong version or token). */
export interface RootRefusal { code: string; message: string; at?: number; next?: string }

/**
 * Where this machine stands with its hub. One classification for every surface (CLI status lines,
 * both doctors, `cafe root test`, the Web's header and Network page), so a refused machine is never
 * shown as "offline" on one of them and "refused" on another.
 */
export type HubLink =
  | { kind: "self" }
  | { kind: "online"; hub?: string }
  | { kind: "refused"; hub?: string; refusal: RootRefusal }
  | { kind: "local" }
  | { kind: "offline"; hub?: string; lastSeenAt?: number }
  /** An older daemon that does not say whether it expects a hub. */
  | { kind: "unknown" };

export interface HubLinkInput {
  isRoot?: boolean;
  /** The configured hub address. */
  root?: string;
  /** The address the uplink actually uses (may be a discovered one). */
  rootConnected?: string;
  rootHostId?: string;
  rootOnline?: boolean;
  rootLastSeenAt?: number;
  rootRefusal?: RootRefusal;
  /** A local configuration problem, not a fact about the current link. */
  rootConfigError?: string;
  /** #384: whether this daemon expects a hub at all; absent from older daemons. */
  rootExpected?: boolean;
}

export function hubLink(h: HubLinkInput): HubLink {
  if (h.isRoot) return { kind: "self" };
  const hub = h.root ?? h.rootConnected;
  const named = hub ? { hub } : {};
  if (h.rootOnline) return { kind: "online", ...named };
  // A hub that answered and refused is not unreachable: retrying will not fix it.
  if (h.rootRefusal) return { kind: "refused", ...named, refusal: h.rootRefusal };
  if (h.rootExpected === false) return { kind: "local" };
  if (h.rootExpected === true || hub || h.rootHostId) return { kind: "offline", ...named, ...(h.rootLastSeenAt ? { lastSeenAt: h.rootLastSeenAt } : {}) };
  return { kind: "unknown" };
}
