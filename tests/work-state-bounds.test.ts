import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

// The work-state projection is pure: protocol types only. It must not reach into the daemon, the
// Store or node (a view computed in a browser bundle or an extension uses the same module).
const specifiers = (text: string) => [...text.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)["']([^"']+)["']/g)].map((m) => m[1]!);

it("keeps the work-state projection free of daemon, store and node imports", () => {
  const file = join(import.meta.dirname, "../packages/protocol/src/work-state.ts");
  const found = specifiers(readFileSync(file, "utf8")).filter((name) => name !== "@cafe/protocol");
  expect(found).toEqual([]);
});
