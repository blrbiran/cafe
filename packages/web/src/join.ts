/** What `GET /api/settings` says about joining this Root (#18, #95). Older daemons send only `address`. */
export interface JoinHint {
  address: string;
  addresses?: string[];
  advertised?: boolean;
  caFingerprint?: string;
  rootHostId?: string;
}

/** One `cafe connect` command per candidate address (#95). Credentials stay placeholders. */
export function joinCommands(j: JoinHint): string[] {
  const list = j.addresses?.length ? j.addresses : [j.address];
  const invite = j.rootHostId ? " --invite CODE" : "";
  return list.map((a) => `cafe connect ${a} --token TOKEN${invite}${j.caFingerprint ? ` --ca-fingerprint ${j.caFingerprint}` : ""}`);
}

/** #247: a command the Root itself returned for this machine (real token + a fresh invite). */
export interface JoinCommand {
  commands: string[];
  inviteExpiresAt?: number;
  inviteHost?: string;
  needsInvite: boolean;
}
