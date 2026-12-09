// Tier 1 (#319): run only the tests related to the diff from the merge base with main, through the
// import graph (`vitest related`). Untracked files count; a changed test file is related to itself.
// A light run: no heavy-job lock, no reruns.
//
//   npm run test:changed                     # base = merge-base HEAD main
//   npm run test:changed -- --base origin/main
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { changedFiles, flagValue, mergeBase } from "./test-support.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const ref = flagValue(argv, "--base") ?? "main";
const base = mergeBase(root, ref);
const files = changedFiles(root, base);
// vitest treats any package.json or vitest/vite config in the list as "rerun everything"; Tier 1 stays
// light, so those go to the full suite (Tier 2) instead.
const isTrigger = (f) => /(^|\/)package(-lock)?\.json$|(^|\/)(vitest|vite)\.config\./.test(f);
const triggers = files.filter(isTrigger);
const sources = files.filter((f) => /\.(m?[jt]sx?|json)$/.test(f) && !isTrigger(f));
if (triggers.length) console.log(`test:changed: ${triggers.join(", ")} changed; their effect is checked by the full suite (npm test), not here`);

if (!sources.length) {
  console.log(`test:changed: ${files.length} changed file(s) since ${base.slice(0, 9)} (${ref}), none is code; nothing to run`);
  process.exit(0);
}
console.log(`test:changed: ${sources.length} changed code file(s) since ${base.slice(0, 9)} (${ref})`);
const r = spawnSync(process.execPath, [join(root, "scripts/test.mjs"), "related", ...sources], { cwd: root, stdio: "inherit" });
if (r.error) throw r.error;
process.exitCode = r.status ?? 1;
