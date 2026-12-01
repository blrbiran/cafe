/**
 * r48: "did you mean" for a recipient. `cafe ask --to revewer` failed with "duty revewer" and
 * nothing else. A name within a small edit distance of a known one is suggested, closest first.
 */
function distance(a: string, b: string): number {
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

export function closeNames(want: string, known: Iterable<string>, limit = 3): string[] {
  const w = want.trim().toLowerCase();
  if (w.length < 3) return [];
  // One edit for short names, two for longer ones: "devv" → "dev", "revewer" → "reviewer".
  const max = w.length <= 4 ? 1 : 2;
  const scored = new Map<string, number>();
  for (const name of known) {
    const n = name.trim();
    if (!n || n === want.trim()) continue;
    const d = distance(w, n.toLowerCase());
    if (d <= max && (scored.get(n) ?? Infinity) > d) scored.set(n, d);
  }
  return [...scored.entries()].sort((x, y) => x[1] - y[1] || x[0].localeCompare(y[0])).slice(0, limit).map(([n]) => n);
}

export function didYouMean(want: string, known: Iterable<string>): string {
  const names = closeNames(want, known);
  return names.length ? ` (did you mean ${names.join(" or ")}?)` : "";
}
