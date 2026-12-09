// T6 (#319), Tier 3: multi-Host stress against the merge base.
//
// Runs the replication / multi-Host test set on the current tree and on the merge base with main,
// interleaved, N rounds, one vitest process at a time, under the heavy-job lock (T3). A busy machine
// slows both sides alike, so there is no load threshold. It reports per-test failure counts for
// branch and base, and fails only when the branch fails a test at least --min-fail times more than
// the base does (default min(2, rounds)).
//
// It runs only when the diff touches replication or storage paths; otherwise it prints
// "skipped: no replication/storage change" (use --force to run anyway).
//
//   npm run test:stress
//   npm run test:stress -- --rounds 5 --force --base origin/main --min-fail 3
//
// The base is checked out with `git worktree add --detach` under the OS temp directory and removed
// afterwards; the person's checkout is not touched. Its node_modules links to this tree's installed
// packages, except @cafe/*, which resolve to the base's own packages. If package-lock.json differs
// from the base, the base gets its own `npm ci` instead.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireHeavyLock } from "./heavy-lock.mjs";
import { checkoutBase } from "./base-checkout.mjs";
import { changedFiles, failuresFromJson, flagValue, git, isolatedTestEnv, compareBase, pickWorkers } from "./test-support.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const rounds = Math.max(1, Number(flagValue(argv, "--rounds") ?? 3));
const minFail = Math.max(1, Number(flagValue(argv, "--min-fail") ?? Math.min(2, rounds)));
const force = argv.includes("--force");
const ref = flagValue(argv, "--base") ?? "main";

const NAMED = [
  "replication-lost-push", "replication-cursor", "log-link", "log-orphan", "log-role-swap", "orphan-event-redelivery",
  "host-assignment-relay", "host-event-auth", "direct-links",
].map((n) => `tests/${n}.test.ts`);
const PATTERN = /replication|^log-|host-|direct-links|uplink/;
// #319 v16 stage 2: the link layer (`links/`) replaced `replication.ts`.
const TOUCHES = /^packages\/daemon\/src\/(links|store|peer)|^packages\/protocol\/src\/peer\.ts$/;

const base = compareBase(root, ref);
const changed = changedFiles(root, base);
const relevant = changed.filter((f) => TOUCHES.test(f));
if (!relevant.length && !force) {
  console.log(`stress-hosts: skipped: no replication/storage change since ${base.slice(0, 9)} (${ref}); --force runs it anyway`);
  process.exit(0);
}
console.log(`stress-hosts: base ${base.slice(0, 9)} (${ref}); ${relevant.length ? `touches ${relevant.join(", ")}` : "forced"}`);

const testSet = (dir) => {
  const found = readdirSync(join(dir, "tests")).filter((f) => f.endsWith(".test.ts") && PATTERN.test(f)).map((f) => `tests/${f}`);
  return [...new Set([...NAMED.filter((f) => existsSync(join(dir, f))), ...found])].sort();
};

await acquireHeavyLock(`stress-hosts ${argv.join(" ")}`.trim());

const started = Date.now();
const baseDir = checkoutBase(root, base, { label: "stress-hosts" });

const sides = { branch: { dir: root, files: testSet(root) }, base: { dir: baseDir, files: testSet(baseDir) } };
const workers = pickWorkers();
// One maxWorkers for both sides and both vitest projects, so the sides are comparable.
const maxWorkers = Math.min(workers.process, workers.inProcess);
console.log(`stress-hosts: ${sides.branch.files.length} files (base has ${sides.base.files.length}), ${rounds} round(s), maxWorkers ${maxWorkers} (${workers.cores} cores, load ${workers.load})`);

const counts = { branch: new Map(), base: new Map() };
const seconds = { branch: [], base: [] };
for (let round = 1; round <= rounds; round++) {
  const order = round % 2 ? ["branch", "base"] : ["base", "branch"];
  for (const side of order) runSide(side, round);
}

report();

function runSide(side, round) {
  const { dir, files } = sides[side];
  const { env, scratch } = isolatedTestEnv();
  const jsonOut = join(scratch, "report.json");
  const vitest = join(dir, "node_modules/vitest/vitest.mjs");
  const t0 = Date.now();
  const r = spawnSync(
    process.execPath,
    [vitest, "run", "--root", dir, "--attachmentsDir", join(scratch, "attachments"), "--maxWorkers", String(maxWorkers),
      "--reporter=dot", "--reporter=json", `--outputFile.json=${jsonOut}`, ...files],
    { cwd: dir, env, stdio: ["ignore", "inherit", "inherit"] },
  );
  const took = (Date.now() - t0) / 1000;
  seconds[side].push(took);
  const result = failuresFromJson(jsonOut, dir);
  const failed = result?.files ?? [];
  if (r.status !== 0 && !failed.length) failed.push({ file: "(run)", tests: [{ test: `vitest exited ${r.status}`, error: "" }] });
  for (const { file, tests } of failed) for (const { test } of tests) bump(counts[side], `${file} > ${test}`);
  const n = failed.reduce((s, f) => s + f.tests.length, 0);
  console.log(`stress-hosts: round ${round} ${side}: ${n} failed test(s), ${took.toFixed(1)} s`);
  rmSync(scratch, { recursive: true, force: true });
}

function report() {
  const keys = [...new Set([...counts.branch.keys(), ...counts.base.keys()])].sort();
  const regressions = keys.filter((k) => (counts.branch.get(k) ?? 0) - (counts.base.get(k) ?? 0) >= minFail);
  const sum = (a) => a.reduce((s, x) => s + x, 0);
  console.log(`\n── stress-hosts: failures per test over ${rounds} round(s) (branch / base) ──`);
  if (!keys.length) console.log("  none on either side");
  for (const k of keys) {
    const mark = regressions.includes(k) ? "BRANCH-ONLY" : "          ";
    console.log(`  ${mark} ${counts.branch.get(k) ?? 0}/${rounds}  ${counts.base.get(k) ?? 0}/${rounds}  ${k}`);
  }
  const onlyBranch = sides.branch.files.filter((f) => !sides.base.files.includes(f));
  if (onlyBranch.length) console.log(`  new on the branch (no base result): ${onlyBranch.join(", ")}`);
  console.log(`time: branch ${sum(seconds.branch).toFixed(1)} s, base ${sum(seconds.base).toFixed(1)} s, total ${((Date.now() - started) / 1000).toFixed(1)} s`);
  console.log(regressions.length ? `FAIL: ${regressions.length} test(s) fail on the branch at least ${minFail}× more than on the base` : "ok: no failure the base does not have");
  process.exitCode = regressions.length ? 1 : 0;
}

function bump(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}
