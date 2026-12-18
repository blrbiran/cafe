export function quoteShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

/** A shell word that reads as typed: quoted only when it holds characters the shell would split or expand. */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : quoteShellArg(value);
}
