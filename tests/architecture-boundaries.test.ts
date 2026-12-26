import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const domain = join(import.meta.dirname, "../packages/daemon/src/domain");

// A source-level dependency check, not a security boundary or a proof of purity.
const specifiers = (text: string) => [...text.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)["']([^"']+)["']/g)].map((match) => match[1]!);
const PURE = new Set(["@cafe/protocol", "@cafe/protocol/names", "@cafe/protocol/peer", "../bounded.ts", "../summary.ts"]);
const allowed = (name: string) => PURE.has(name) || /^\.\/[\w-]+\.ts$/.test(name);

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

/**
 * Round 91 (#319 v8 C): a store domain module may depend on the database primitives and on sibling
 * domains, never on the composition root that owns them (`store.ts`), the daemon, or the server.
 *
 * This is the boundary that makes the split worth doing: without it, `store/inbox.ts` could import
 * `Store` "just for the type", the two would form a cycle, and the next domain slice would copy the
 * mistake. It is a source-level check, not a proof — the same limit the domain rule already states.
 */
const storeDir = join(import.meta.dirname, "../packages/daemon/src/store");
const storeAllowed = (name: string) =>
  name === "@cafe/protocol" || name === "@cafe/protocol/peer" || // the shared error type
  /^\.\/[\w-]+\.ts$/.test(name) ||          // a sibling domain
  name === "node:util" || name === "node:crypto" || name === "node:fs" || name === "node:sqlite"; // side-effect-free standard modules

it("keeps store domains independent of the composition root and the daemon", () => {
  const files = readdirSync(storeDir).filter((name) => name.endsWith(".ts"));
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const source = readFileSync(join(storeDir, file), "utf8");
    const offenders = specifiers(source).filter((name) => !storeAllowed(name));
    expect(offenders, file).toEqual([]);
    // Re-exporting a forbidden module is the same dependency as importing it.
    expect(source, file).not.toMatch(/from\s+["']\.\.\/store\.ts["']/);
    expect(source, file).not.toMatch(/from\s+["']\.\.\/daemon\.ts["']/);
  }
});

/**
 * Round 92 (#319 v9 §4.1 rule 2): a daemon service gets its facts through an explicit, narrow deps
 * interface. Importing the Daemon (even "just for the type") or the HTTP layer would let it reach
 * the whole object again, which is the coupling the split removes.
 */
const servicesDir = join(import.meta.dirname, "../packages/daemon/src/services");
it("keeps daemon services independent of the Daemon and the server", () => {
  const files = readdirSync(servicesDir).filter((name) => name.endsWith(".ts"));
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const source = readFileSync(join(servicesDir, file), "utf8");
    const forbidden = specifiers(source).filter((name) => /(^|\/)(daemon|server|store)\.ts$/.test(name));
    expect(forbidden, file).toEqual([]);
  }
});
