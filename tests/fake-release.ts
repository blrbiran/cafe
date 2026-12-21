import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";

/**
 * Round 172: a minimal npm-style release tarball (`package/…`) whose `bin/cafe.js` answers the
 * updater's probes. `daemon` adds a `daemon run` body (plain JS, `args`/`version` in scope).
 */
export function fakeRelease(work: string, version: string, opts: { protocol?: number; schema?: number; handover?: boolean; name?: string; engines?: string; daemon?: string } = {}): string {
  const root = join(work, `rel-${version}`);
  const pkg = join(root, "package");
  for (const d of ["bin", "dist", "web"]) mkdirSync(join(pkg, d), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({
    name: opts.name ?? "@blrbiran/cafe", version,
    ...(opts.engines ? { engines: { node: opts.engines } } : {}),
    cafe: { protocol: opts.protocol ?? PROTOCOL_VERSION, ...(opts.handover === false ? {} : { handover: 1 }) },
  }));
  writeFileSync(join(pkg, "dist", "cli.js"), "// fake\n");
  writeFileSync(join(pkg, "web", "index.html"), "<title>cafe</title>\n");
  writeFileSync(join(pkg, "bin", "cafe.js"), `const args = process.argv.slice(2);
const version = ${JSON.stringify(version)};
if (args[0] === "--version") { console.log(version); process.exit(0); }
if (args[0] === "protocol-version") { console.log(${opts.protocol ?? PROTOCOL_VERSION}); process.exit(0); }
if (args[0] === "schema-version") { console.log(${opts.schema ?? 14}); process.exit(0); }
${opts.daemon ?? ""}
`);
  const tgz = join(work, `cafe-${version}.tgz`);
  execFileSync("tar", ["-czf", tgz, "-C", root, "package"]);
  return tgz;
}
