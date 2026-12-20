// Tier 4 (#319): everything before a release, in one command, one heavy job at a time.
//
//   npm run gate:release
//
// Holds the heavy-job lock for the whole gate (its steps see CAFE_HEAVY_LOCK_HELD and do not wait
// for it), runs every step even after a failure, and prints one line per step. The page gate (T1)
// runs as `npm run gate:pages` once that script exists; until then it is reported as not available.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireHeavyLock } from "./heavy-lock.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts ?? {};

const steps = [
  ["full suite", ["npm", "test"]],
  ["multi-Host stress", ["npm", "run", "test:stress", "--", "--force"]],
  ["page gate", scripts["gate:pages"] ? ["npm", "run", "gate:pages"] : null],
  ["routing eval", ["npm", "run", "routing:eval"]],
  ["authority drill", ["node", "scripts/authority-drill.ts"]],
  ["release smoke test", ["npm", "run", "test:release"]],
  // Round 171 (#27): a child follows its hub across a protocol change on real releases.
  ["hub follow", ["node", "scripts/check-hub-follow.ts"]],
  // The same smoke test on a Home the newest older npm release made: what an upgrading person runs.
  ["upgrade from the published release", ["npm", "run", "test:release", "--", "--skip-build", "--upgrade-from", "published"]],
];

await acquireHeavyLock("gate:release");
const results = [];
for (const [name, cmd] of steps) {
  if (!cmd) {
    results.push(`skip  ${name}: not available yet (no gate:pages script)`);
    continue;
  }
  console.log(`\n── gate:release: ${name} (${cmd.join(" ")}) ──`);
  const t0 = Date.now();
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd: root, stdio: "inherit" });
  const took = `${((Date.now() - t0) / 1000).toFixed(0)} s`;
  const ok = r.status === 0;
  if (!ok) process.exitCode = 1;
  results.push(`${ok ? "ok  " : "FAIL"}  ${name} (${took})`);
}
console.log(`\n── gate:release ──\n${results.join("\n")}`);
