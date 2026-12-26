// Shared pieces of the test runners (scripts/test.mjs, test-changed.mjs, stress-hosts.mjs).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join, relative } from "node:path";

/**
 * The environment every test run uses: a scratch CAFE_HOME, no route to the person's daemon or
 * credentials, no mDNS. Returns the env and the scratch directory.
 */
export function isolatedTestEnv(base = process.env) {
  const scratch = mkdtempSync(join(tmpdir(), "cafe-test-"));
  const env = { ...base, CAFE_HOME: scratch, CAFE_DAEMON: "127.0.0.1:1", CAFE_DISCOVERY: "0", CAFE_TEST_ISOLATED: "1" };
  delete env.CAFE_TOKEN;
  // #235: under a heavy load or a constrained CI box, callers can pass CAFE_TEST_TIME_SCALE=2 (or
  // higher) to enlarge every FAST timer and the heartbeat hook together.
  const scale = Math.max(1, Number(env.CAFE_TEST_TIME_SCALE) || 1);
  env.CAFE_TEST_TIME_SCALE = String(scale);
  env.CAFE_HEARTBEAT_INTERVAL_MS = String(Math.round(200 * scale));
  return { env, scratch };
}

/**
 * T4: worker counts from the core count and the 1-minute load. Each vitest project keeps its own
 * ceiling (vitest.config.ts: in-process = half the cores, process = 4) and gets half of the idle
 * cores, never below a small floor and never above its ceiling.
 *
 * #319 v18 §3.E.1: the old floor of 2 collapsed a full run to two workers whenever the machine was
 * already busy (`idle = cores − load`), making it ~3× slower exactly when the run was competing with
 * something else. The floor now scales with the machine (a quarter of the cores, at least 2) and is
 * still capped by the project ceiling; `CAFE_TEST_WORKERS` is the one explicit override.
 */
export function pickWorkers() {
  const cores = availableParallelism();
  const load = loadavg()[0];
  const idle = Math.max(0, cores - load);
  const override = Number(process.env.CAFE_TEST_WORKERS) || undefined;
  const fit = (ceiling) => override ?? Math.max(Math.min(ceiling, Math.max(2, Math.ceil(cores / 4))), Math.min(ceiling, Math.floor(idle / 2)));
  const ceilings = { inProcess: Math.max(2, Math.floor(cores / 2)), process: 4 };
  return { cores, load: Math.round(load * 10) / 10, inProcess: fit(ceilings.inProcess), process: fit(ceilings.process), ceilings };
}

/**
 * Failed files and tests from a vitest JSON report. A file that failed without a failed test (an
 * import error, a hook) is listed with test "(file)".
 */
export function failuresFromJson(path, root) {
  if (!existsSync(path)) return null;
  let report;
  try {
    report = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  const files = [];
  for (const result of report.testResults ?? []) {
    const failedTests = (result.assertionResults ?? []).filter((t) => t.status === "failed");
    if (result.status !== "failed" && !failedTests.length) continue;
    const file = relative(root, result.name);
    const tests = failedTests.map((t) => ({ test: t.fullName, error: firstLine(t.failureMessages?.[0]), ...failedAt(t.failureMessages?.[0], file, root) }));
    if (!tests.length) tests.push({ test: "(file)", error: firstLine(result.message) });
    files.push({ file, tests });
  }
  return { files, total: report.numTotalTestSuites ?? (report.testResults ?? []).length };
}

export function firstLine(text) {
  return String(text ?? "").split("\n").find((l) => l.trim())?.trim().slice(0, 300) ?? "";
}

/** Where a failure happened: the innermost line of the test file itself (a shared helper such as `waitFor`
 *  says nothing), else the innermost line of this repository. */
function failedAt(text, file, root) {
  const lines = String(text ?? "").split("\n").filter((l) => /^\s*at /.test(l) && !l.includes("/node_modules/"))
    .flatMap((l) => { const at = l.lastIndexOf(`${root}/`); return at < 0 ? [] : [/^(.+?:\d+)(?=[:)]|$)/.exec(l.slice(at + root.length + 1))?.[1]].filter(Boolean); });
  const at = lines.find((l) => l.startsWith(`${file}:`)) ?? lines[0];
  return at ? { at } : {};
}

export function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** The merge base with main (or the given ref). A checkout of a tag, as in a release run, has no local
 *  `main`, only `origin/main`. */
export function mergeBase(cwd, ref = "main") {
  const local = git(["for-each-ref", "--format=%(refname)", `refs/heads/${ref}`, `refs/remotes/origin/${ref}`], cwd).split("\n")[0];
  return git(["merge-base", "HEAD", local || ref], cwd);
}

/** The commit an A/B script compares against: the merge base with `ref`, or, on that branch itself
 *  (merge base = HEAD), the state before the last merge (HEAD^1). */
export function compareBase(cwd, ref = "main") {
  const base = mergeBase(cwd, ref);
  return base === git(["rev-parse", "HEAD"], cwd) ? git(["rev-parse", "HEAD^1"], cwd) : base;
}

/** Paths changed between `base` and the working tree, plus untracked files, that still exist. */
export function changedFiles(cwd, base) {
  const diff = git(["diff", "--name-only", base], cwd).split("\n");
  const untracked = git(["ls-files", "--others", "--exclude-standard"], cwd).split("\n");
  return [...new Set([...diff, ...untracked])].filter((f) => f && existsSync(join(cwd, f))).sort();
}

/** Value of `--name <v>` or `--name=<v>`. */
export function flagValue(argv, name) {
  const i = argv.findIndex((a) => a === name || a.startsWith(`${name}=`));
  if (i < 0) return undefined;
  return argv[i].includes("=") ? argv[i].slice(name.length + 1) : argv[i + 1];
}
