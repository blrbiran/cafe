import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Round 92 (#319 v9): moving a member out of a class tends to leave its one-line doc comment behind,
 * stacked on the next member's. TypeScript attaches only the last comment, so the stray one silently
 * describes nothing (17 one-line and 16 multi-line blocks were found after the S1–S5 splits; the
 * multi-line ones included the `Daemon` class doc). A JSDoc that ends directly above another JSDoc
 * is that pattern; a file header needs a blank line after it.
 */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" || e.name === "dist" ? [] : sources(p);
    return /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

describe("doc comment hygiene (#319 v9)", () => {
  it("has no orphaned doc comment stacked on another", () => {
    const root = join(import.meta.dirname, "..", "packages");
    const orphans: string[] = [];
    for (const pkg of readdirSync(root)) {
      let files: string[] = [];
      try { files = sources(join(root, pkg, "src")); } catch { continue; }
      for (const file of files) {
        const lines = readFileSync(file, "utf8").split("\n");
        for (let i = 0; i + 1 < lines.length; i++) {
          const a = lines[i]!.trim();
          if (a.endsWith("*/") && lines[i + 1]!.trim().startsWith("/**")) orphans.push(`${file}:${i + 1}`);
        }
      }
    }
    expect(orphans).toEqual([]);
  });
});
