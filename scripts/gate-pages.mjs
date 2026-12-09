// #319 (test infra T1 + T3), Tier 3/4: the write-cost gate, deterministic, against a base commit.
//
//   npm run gate:pages                       # vs the merge base with main; HEAD^1 when on main itself
//   npm run gate:pages -- --base origin/main --max-increase=1% --orders=120
//
// Runs scripts/pages-gate.ts `compare <base checkout> .` (one deterministic single-process run per
// side, ~5 s each) under the heavy-job lock. Skipped when nothing under packages/ changed (no write
// path can have moved); --force runs it anyway. Exits non-zero when pages per Order grow more than
// --max-increase (default 1%).
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireHeavyLock } from "./heavy-lock.mjs";
import { checkoutBase } from "./base-checkout.mjs";
import { changedFiles, flagValue, git, mergeBase } from "./test-support.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const ref = flagValue(argv, "--base") ?? "main";
const force = argv.includes("--force");
const head = git(["rev-parse", "HEAD"], root).trim();
let base = mergeBase(root, ref);
// On main itself the merge base is HEAD: compare with the state before the last merge.
if (base === head) base = git(["rev-parse", "HEAD^1"], root).trim();
const changed = changedFiles(root, base).filter((f) => f.startsWith("packages/"));
if (!changed.length && !force) {
  console.log(`gate-pages: skipped: nothing under packages/ changed since ${base.slice(0, 9)}; --force runs it anyway`);
  process.exit(0);
}
await acquireHeavyLock(`gate-pages ${argv.join(" ")}`.trim());
console.log(`gate-pages: base ${base.slice(0, 9)} vs HEAD ${head.slice(0, 9)}`);
const baseDir = checkoutBase(root, base, { label: "gate-pages" });
const pass = argv.filter((a) => /^--(max-increase|orders|history|metric|batch)=/.test(a) || a === "--breakdown");
if (!pass.some((a) => a.startsWith("--max-increase="))) pass.push("--max-increase=1%");
const r = spawnSync(process.execPath, [join(root, "scripts/pages-gate.ts"), "compare", baseDir, root, ...pass], { cwd: root, stdio: "inherit" });
process.exitCode = r.status ?? 1;
