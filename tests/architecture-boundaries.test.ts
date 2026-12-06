import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const domain = join(import.meta.dirname, "../packages/daemon/src/domain");

// A source-level dependency check, not a security boundary or a proof of purity.
const specifiers = (text: string) => [...text.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)["']([^"']+)["']/g)].map((match) => match[1]!);
const allowed = (name: string) => name === "@cafe/protocol" || name === "../bounded.ts" || /^\.\/[\w-]+\.ts$/.test(name);

it("keeps kernel rules independent of Daemon, Store, and runtime dependencies", () => {
  const files = readdirSync(domain).filter((name) => name.endsWith(".ts"));
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const source = readFileSync(join(domain, file), "utf8");
    expect(specifiers(source).filter((name) => !allowed(name)), file).toEqual([]);
  }
});

it("detects direct, re-exported, and literal dynamic runtime dependencies", () => {
  const source = `import type { Store } from "../store.ts";
    export { Daemon } from "../daemon.ts";
    const load = () => import("node:fs");
    import { apply } from "./settlement.ts";`;
  expect(specifiers(source).filter((name) => !allowed(name))).toEqual(["../store.ts", "../daemon.ts", "node:fs"]);
});
