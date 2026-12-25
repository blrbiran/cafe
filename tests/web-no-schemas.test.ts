import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const entries: Record<string, string> = JSON.parse(readFileSync(join(root, "packages/protocol/package.json"), "utf8")).exports;

/** Every module the page loads, by following its run-time imports (a type import is erased). */
it("the Web page does not load Zod", () => {
  const web = join(root, "packages/web/src");
  const queue = readdirSync(web, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f)).map((f) => join(web, f));
  const seen = new Set<string>();
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, spec] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s(?!type\b)[^;]*?["']([^"']+)["'];/gm)) {
      expect(spec, `${file} loads the schemas; take a function from @cafe/protocol/thread-facts, or import a type`).not.toBe("zod");
      if (spec!.startsWith("@cafe/protocol")) queue.push(join(root, "packages/protocol", entries[`.${spec!.slice("@cafe/protocol".length)}`]!));
      else if (file.includes("/protocol/src/") && spec!.startsWith(".")) queue.push(resolve(dirname(file), spec!));
    }
  }
  expect([...seen].some((f) => f.endsWith("thread-facts.ts"))).toBe(true);
});
