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
  /** #247: several addresses share one one-use invite (only the first command carries it). */
  inviteOneUse?: boolean;
}

/**
 * #247: which pieces of copy belong next to the join block. A runnable command (minted on the Root,
 * real token + fresh invite) must NOT be described as a placeholder template — the same screen used
 * to say "TOKEN/CODE are placeholders, pasting fails" directly above a command that runs as-is.
 * Exactly one of these is shown.
 */
export interface JoinCopyPlan {
  /** The commands the person is looking at are runnable as-is. */
  runnable: boolean;
  /** When not runnable: this is a template whose TOKEN/CODE must be replaced. */
  template: boolean;
  /** Explain that the invite is one-use: trying several addresses burns it. */
  inviteOneUse: boolean;
}

export function joinCopyPlan(input: { commands: string[]; minted: boolean; needsInvite?: boolean; inviteOneUse?: boolean }): JoinCopyPlan {
  const runnable = input.minted && !input.needsInvite && input.commands.length > 0;
  // The daemon knows whether it actually minted one invite for several addresses; fall back to the
  // command count for an older daemon that does not send the flag.
  return { runnable, template: !runnable, inviteOneUse: runnable && (input.inviteOneUse ?? input.commands.length > 1) };
}
