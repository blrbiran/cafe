// cafe test runner: vitest in an isolated environment (scratch CAFE_HOME, no CAFE_TOKEN, no route to
// the person's daemon), sized to the machine, with heavy jobs serialized and flakes sorted out.
//
// Tiers (docs/superpowers/specs/2026-12-09-cafe-test-infra-plan.md, #319):
//   1  npm run test:changed          only tests related to the diff from the merge base with main
//                                    (import graph; untracked files count). Every change, every agent.
//   1  npm test -- tests/x.test.ts   an explicit file list: a light run.
//   2  npm test                      the full suite, once per round, by the integrator only.
//   3  npm run test:stress           multi-Host stress vs the merge base, when the diff touches
//                                    replication or storage (scripts/stress-hosts.mjs).
//   4  npm run gate:release          everything before a release (scripts/gate-release.mjs).
// Docs-only changes need no run.
//
// What this script adds around `vitest run`:
//   T3  a full-suite run takes the heavy-job lock (scripts/heavy-lock.mjs) and waits for another
//       heavy job to finish; explicit file lists and `related` runs do not.
//   T4  each vitest project's worker count follows the 1-minute load (half the idle cores, at least
//       2, never above vitest.config.ts' ceiling); the choice is printed. An explicit --maxWorkers
//       from the caller wins.
//   T5  after a full-suite run, each failing file is rerun alone, up to 2 times. A file that then
//       passes is intermittent: reported and appended to tests/.flaky.jsonl. One that keeps failing
//       is a real failure (non-zero exit). The whole suite is never rerun.
//
//   node scripts/test.mjs [vitest args...]          `vitest run ...`
//   node scripts/test.mjs related <files...>        `vitest related --run <files>` (test:changed)
// Env: CAFE_TEST_RERUN=0 skips the reruns; CAFE_TEST_RERUN=1 forces them on a filtered run.
// CAFE_TEST_HEAVY=1 makes a filtered run take the heavy-job lock too.
// CAFE_TEST_FLAKY_RECORD=<path> writes the flaky record elsewhere; CAFE_TEST_TIME_SCALE=2 enlarges
// every test timer.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { loadavg } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireHeavyLock } from "./heavy-lock.mjs";
import { failuresFromJson, isolatedTestEnv, pickWorkers } from "./test-support.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const vitest = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
const flakyRecord = process.env.CAFE_TEST_FLAKY_RECORD || join(root, "tests/.flaky.jsonl");

let args = process.argv.slice(2);
const related = args[0] === "related";
if (related) args = args.slice(1);

// vitest flags that take a value: the token after them is not a file filter.
const VALUE_FLAGS = new Set([
  "--maxWorkers", "--minWorkers", "--project", "-t", "--testNamePattern", "--reporter", "--outputFile", "--shard",
  "--config", "-c", "--root", "-r", "--dir", "--attachmentsDir", "--testTimeout", "--hookTimeout", "--bail", "--retry",
  "--exclude", "--environment", "--pool", "--mode", "--sequence.seed", "--sequence.shuffle", "--changed",
]);
const fileFilters = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a.startsWith("-")) {
    if (!a.includes("=") && VALUE_FLAGS.has(a)) i++;
    continue;
  }
  fileFilters.push(a);
}
const fullSuite = !related && fileFilters.length === 0;
const rerunMode = process.env.CAFE_TEST_RERUN;
const rerunFailures = rerunMode === "1" || (rerunMode !== "0" && fullSuite);

const { env, scratch } = isolatedTestEnv();
const jsonOut = process.env.CAFE_TEST_REPORT_FILE || join(scratch, "vitest-report.json");
env.CAFE_TEST_JSON_OUT = jsonOut;

const callerWorkers = args.some((a) => a === "--maxWorkers" || a.startsWith("--maxWorkers="));
const load = Math.round(loadavg()[0] * 10) / 10;
if (callerWorkers) {
  console.log(`test: workers from the caller's --maxWorkers (load ${load})`);
} else {
  const w = pickWorkers();
  env.CAFE_TEST_MAX_WORKERS_IN_PROCESS = String(w.inProcess);
  env.CAFE_TEST_MAX_WORKERS_PROCESS = String(w.process);
  console.log(
    `test: workers in-process ${w.inProcess}/${w.ceilings.inProcess}, process ${w.process}/${w.ceilings.process} ` +
      `(${w.cores} cores, load ${w.load})`,
  );
}

const heavy = fullSuite || process.env.CAFE_TEST_HEAVY === "1";
if (heavy) await acquireHeavyLock(`npm test ${args.join(" ")}`.trim());

const runVitest = (extra, reportPath) =>
  spawnSync(process.execPath, [vitest, ...extra], {
    cwd: root,
    env: { ...env, CAFE_TEST_JSON_OUT: reportPath },
    stdio: "inherit",
  });

const command = related
  ? ["related", "--run", "--passWithNoTests", "--attachmentsDir", join(scratch, "attachments"), ...args]
  : ["run", "--attachmentsDir", join(scratch, "attachments"), ...args];
const start = performance.now();
const result = runVitest(command, jsonOut);
const initialMs = performance.now() - start;
if (result.error) throw result.error;
let exitCode = result.status ?? 1;
const report = failuresFromJson(jsonOut, root);

if (related && report && report.total === 0) {
  console.log("test: no test is related to the changed files; nothing to run");
  exitCode = 0;
}

const retried = exitCode !== 0 && rerunFailures && Boolean(report?.files.length);
if (retried) {
  exitCode = rerunFailedFiles(report.files);
} else if (exitCode !== 0 && rerunFailures && report) {
  console.log("\ntest: the run failed outside any test file (see above); nothing to rerun");
}
const total = retried ? `; ${((performance.now() - start) / 1000).toFixed(2)} s including reruns` : "";
console.log(`test: wall clock ${(initialMs / 1000).toFixed(2)} s for initial run${total} (excludes lock wait)`);
process.exitCode = exitCode;

function rerunFailedFiles(failed) {
  const real = [];
  const intermittent = [];
  console.log(`\ntest: rerunning ${failed.length} failing file(s) alone, up to 2 times each`);
  for (const { file, tests } of failed) {
    let passedOn = 0;
    for (let attempt = 1; attempt <= 2 && !passedOn; attempt++) {
      const out = join(scratch, `rerun-${attempt}-${file.replace(/[^\w.-]/g, "_")}.json`);
      const r = runVitest(["run", "--attachmentsDir", join(scratch, "attachments"), file], out);
      if (r.status === 0) passedOn = attempt;
    }
    if (passedOn) intermittent.push({ file, tests, passedOn });
    else real.push({ file, tests });
  }

  const date = new Date().toISOString();
  for (const { file, tests } of intermittent) {
    for (const failed of tests) appendFileSync(flakyRecord, `${JSON.stringify({ date, file, load, ...failed })}\n`);
  }

  console.log("\n── test summary ──");
  console.log(`real failures: ${real.length}`);
  for (const { file, tests } of real) for (const { test, error, at } of tests) console.log(`  FAIL  ${file} > ${test}: ${error}${at ? ` (${at})` : ""}`);
  console.log(`intermittent (passed alone on a rerun, recorded in ${flakyRecord}): ${intermittent.length}`);
  for (const { file, tests, passedOn } of intermittent) {
    for (const { test, error, at } of tests) console.log(`  FLAKY ${file} > ${test} (passed on rerun ${passedOn}): ${error}${at ? ` (${at})` : ""}`);
  }
  const top = repeatOffenders();
  if (top.length) {
    console.log("top repeat offenders in the flaky record (fix these):");
    for (const [key, n] of top) console.log(`  ${n}×  ${key}`);
  }
  return real.length ? 1 : 0;
}

function repeatOffenders() {
  if (!existsSync(flakyRecord)) return [];
  const counts = new Map();
  for (const line of readFileSync(flakyRecord, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const { file, test } = JSON.parse(line);
      const key = `${file} > ${test}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    } catch {}
  }
  return [...counts].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 5);
}
