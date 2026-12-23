import { editDistance } from "@cafe/protocol/suggest";
import type { ChannelInfo } from "./api.ts";

/**
 * #119: a small, busier channel that is a couple of letters from a bigger one (or one a team uses)
 * is probably a typo. Only a hint next to the Hide button; nothing is merged or renamed.
 */
export function typoOf(c: ChannelInfo, all: ChannelInfo[]): string | undefined {
  if (c.name === "default" || c.teams.length || c.name.length < 4) return undefined;
  return all.find((o) => o.name !== c.name && !o.hidden && (o.teams.length > 0 || o.threads > c.threads) && Math.abs(c.name.length - o.name.length) <= 2 && editDistance(c.name, o.name) <= 2)?.name;
}
