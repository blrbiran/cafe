// #287: message renderers return a plain rows object instead of a pi-tui `Text`. omp 19.4 refuses to
// load an extension that imports `@earendil-works/pi-tui` (its reactive pi-tui replaced that API); both
// pi and omp accept any `{ render(width): string[] }`, which is all a `Text` ever was to them.

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/y;

/** Columns a code point takes. Wide and emoji count 2, combining marks 0; ambiguous ones count 1. */
export function charWidth(cp: number): number {
  if (cp === 0 || cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || cp === 0xfe0f || (cp >= 0xfe00 && cp <= 0xfe0e)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd) ||
    (cp >= 0x2600 && cp <= 0x27bf)
  ) return 2;
  return 1;
}

/** Visible columns of a line, ignoring ANSI escapes. */
export function visibleWidth(line: string): number {
  let w = 0;
  for (let i = 0; i < line.length;) {
    ANSI.lastIndex = i;
    const m = ANSI.exec(line);
    if (m) { i += m[0].length; continue; }
    const cp = line.codePointAt(i)!;
    w += charWidth(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return w;
}

/** Break one line into pieces of at most `width` columns; escapes are kept and never split. */
function wrapLine(line: string, width: number): string[] {
  const out: string[] = [];
  let cur = "";
  let w = 0;
  for (let i = 0; i < line.length;) {
    ANSI.lastIndex = i;
    const m = ANSI.exec(line);
    if (m) { cur += m[0]; i += m[0].length; continue; }
    const cp = line.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const cw = charWidth(cp);
    if (w + cw > width && w > 0) { out.push(cur); cur = ""; w = 0; }
    cur += ch;
    w += cw;
    i += ch.length;
  }
  out.push(cur);
  return out;
}

/** A renderable block of text: wrapped to the viewport, with `padX` spaces on each side. */
export function textRows(text: string, padX = 1): { render(width: number): string[]; invalidate(): void } {
  return {
    render(width: number): string[] {
      const pad = " ".repeat(Math.max(0, Math.min(padX, Math.floor((width - 1) / 2))));
      const inner = Math.max(1, width - pad.length * 2);
      const reset = text.includes("\x1b[") ? "\x1b[0m" : "";
      return text.split("\n").flatMap((line) => wrapLine(line.replace(/\t/g, "  "), inner)).map((row) => `${pad}${row}${reset}`);
    },
    invalidate() {},
  };
}
