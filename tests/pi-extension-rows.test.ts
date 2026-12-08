import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { charWidth, textRows } from "../packages/pi-extension/src/rows.ts";

/** The test's own oracle: visible columns of a row, ANSI escapes stripped, widths from `charWidth`. */
function visibleWidth(line: string): number {
  let w = 0;
  for (const ch of line.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")) w += charWidth(ch.codePointAt(0)!);
  return w;
}

// #287: omp 19.4 refuses an extension that imports @earendil-works/pi-tui; the renderers return a
// plain rows object both runtimes accept. pi-tui rejects a row wider than the viewport, so the
// wrapping must hold for ANSI colour, CJK and emoji.
describe("message rows (#287)", () => {
  it("never imports pi-tui", () => {
    for (const file of ["cafe.ts", "rows.ts", "params.ts", "roster.ts"]) {
      const src = readFileSync(resolve(import.meta.dirname, "../packages/pi-extension/src", file), "utf8");
      expect(src, file).not.toMatch(/from\s+["']@earendil-works\/pi-tui["']|import\(\s*["']@earendil-works\/pi-tui/);
    }
  });

  it("keeps every row within the width, padded on both sides", () => {
    const text = `\x1b[36m☕ Order from orch#1@host\x1b[39m\n${"中文内容与 ascii mixed 😀 ".repeat(12)}\n\tindented`;
    for (const width of [8, 20, 41, 80]) {
      const rows = textRows(text, 1).render(width);
      expect(rows.length).toBeGreaterThan(2);
      for (const row of rows) expect(visibleWidth(row), `${width}: ${JSON.stringify(row)}`).toBeLessThanOrEqual(width);
      expect(rows[0]!.startsWith(" ")).toBe(true);
    }
  });

  it("keeps the text and its order", () => {
    const rows = textRows("first line\nsecond", 1).render(80);
    expect(rows.map((r) => r.trim())).toEqual(["first line", "second"]);
    expect(textRows("x", 1).invalidate).toBeTypeOf("function");
  });

  it("counts escapes as zero width and wide characters as two", () => {
    expect(textRows("\x1b[31mab\x1b[0m", 0).render(2)).toHaveLength(1);
    expect(textRows("中文", 0).render(4)).toHaveLength(1);
    expect(textRows("中文", 0).render(3)).toHaveLength(2);
    expect(charWidth("☕".codePointAt(0)!)).toBe(2);
  });
});
