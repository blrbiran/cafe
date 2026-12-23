/** Dependency-free "did you mean", shared by recipients, commands, settings, file fields and the Web UI. */
export function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return row[b.length]!;
}

/**
 * Known names close to a misspelt one, closest first: one edit for a short name, two for a longer one
 * ("devv" → "dev", "revewer" → "reviewer"). With `prefix`, a name that starts with the word counts too
 * ("desc" → "description"): right for a fixed vocabulary, too eager for people's own names.
 */
export function closeNames(want: string, known: Iterable<string>, { limit = 3, prefix = false } = {}): string[] {
  const word = want.trim().toLowerCase();
  if (word.length < 3) return [];
  const max = word.length <= 4 ? 1 : 2;
  const scored = new Map<string, number>();
  for (const name of known) {
    const n = name.trim();
    if (!n || n === want.trim()) continue;
    const lower = n.toLowerCase();
    const d = prefix && (lower.startsWith(word) || (lower.length >= 3 && word.startsWith(lower))) ? 1 : editDistance(word, lower);
    if (d <= max) scored.set(n, d);
  }
  return [...scored.entries()].sort((x, y) => x[1] - y[1] || Math.abs(x[0].length - word.length) - Math.abs(y[0].length - word.length) || x[0].localeCompare(y[0])).slice(0, limit).map(([n]) => n);
}

export function didYouMean(want: string, known: Iterable<string>, options?: { prefix?: boolean }): string {
  const names = closeNames(want, known, options);
  return names.length ? ` (did you mean ${names.join(" or ")}?)` : "";
}
