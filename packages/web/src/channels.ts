import type { ChannelInfo } from "./api.ts";

/** Levenshtein distance, capped: only "is it within 2 edits" matters. */
function near(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 2) return false;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]! <= 2;
}

/**
 * #119: a small, busier channel that is a couple of letters from a bigger one (or one a team uses)
 * is probably a typo. Only a hint next to the Hide button; nothing is merged or renamed.
 */
export function typoOf(c: ChannelInfo, all: ChannelInfo[]): string | undefined {
  if (c.name === "default" || c.teams.length || c.name.length < 4) return undefined;
  return all.find((o) => o.name !== c.name && !o.hidden && (o.teams.length > 0 || o.threads > c.threads) && near(c.name, o.name))?.name;
}
