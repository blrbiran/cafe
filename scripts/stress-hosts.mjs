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
import { changedFiles, failuresFromJson, flagValue, git, isolatedTestEnv, mergeBase, pickWorkers } from "./test-support.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const rounds = Math.max(1, Number(flagValue(argv, "--rounds") ?? 3));
const minFail = Math.max(1, Number(flagValue(argv, "--min-fail") ?? Math.min(2, rounds)));
const force = argv.includes("--force");
const ref = flagValue(argv, "--base") ?? "main";

const NAMED = [
  "replication-lost-push", "replication-cursor", "replication-paging", "orphan-event-redelivery",
  "host-assignment-relay", "host-event-auth", "direct-links",
].map((n) => `tests/${n}.test.ts`);
const PATTERN = /replication|host-|direct-links|uplink/;
const TOUCHES = /^packages\/daemon\/src\/(replication|store|peer)|^packages\/protocol\/src\/peer\.ts$/;

const base = mergeBase(root, ref);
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
const baseDir = join(mkdtempSync(join(tmpdir(), "cafe-stress-")), "base");
let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  try {
    const nm = join(baseDir, "node_modules");
    if (existsSync(nm) && lstatSync(nm).isDirectory()) unlinkLinks(nm);
  } catch {}
  const removed = spawnSync("git", ["worktree", "remove", "--force", baseDir], { cwd: root, stdio: "ignore" }).status === 0;
  rmSync(dirname(baseDir), { recursive: true, force: true });
  if (!removed) spawnSync("git", ["worktree", "prune"], { cwd: root, stdio: "ignore" });
};
process.once("exit", cleanup);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.once(signal, () => {
    cleanup();
    process.kill(process.pid, signal);
  });
}

git(["worktree", "add", "--detach", baseDir, base], root);
prepareModules();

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

function prepareModules() {
  const lockOf = (dir) => (existsSync(join(dir, "package-lock.json")) ? readFileSync(join(dir, "package-lock.json"), "utf8") : "");
  if (lockOf(root) !== lockOf(baseDir)) {
    console.log("stress-hosts: package-lock.json differs from the base; npm ci in the base worktree");
    const r = spawnSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: baseDir, stdio: "inherit" });
    if (r.status !== 0) throw new Error("npm ci in the base worktree failed");
    return;
  }
  // Same dependencies: link this tree's installed packages, but resolve @cafe/* to the base's own.
  const nm = join(baseDir, "node_modules");
  mkdirSync(nm);
  for (const entry of readdirSync(join(root, "node_modules"))) {
    if (entry.startsWith(".") && entry !== ".bin") continue; // caches stay per tree
    if (entry === "@cafe") continue;
    symlinkSync(join(root, "node_modules", entry), join(nm, entry));
  }
  mkdirSync(join(nm, "@cafe"));
  for (const pkg of readdirSync(join(baseDir, "packages"))) {
    if (!existsSync(join(baseDir, "packages", pkg, "package.json"))) continue;
    const name = JSON.parse(readFileSync(join(baseDir, "packages", pkg, "package.json"), "utf8")).name;
    if (name?.startsWith("@cafe/")) symlinkSync(join(baseDir, "packages", pkg), join(nm, "@cafe", basename(name)));
  }
}

/** Remove the symlinks we made (never their targets), then the directories. */
function unlinkLinks(dir) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) unlinkSync(p);
    else if (st.isDirectory()) unlinkLinks(p);
  }
  rmSync(dir, { recursive: true, force: true });
}
