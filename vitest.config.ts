import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";
import { AGENT_HOST_MARKERS } from "./packages/cli/src/caller.ts";

// #235: one knob enlarges every FAST daemon timer and the test-side waits together, so a busy
// machine fails fewer tests while the daemon is correctly slow (scripts/test.mjs reads this too).
const TIME_SCALE = Math.max(1, Number(process.env.CAFE_TEST_TIME_SCALE) || 1);

// #265: `npx vitest run` must be the same environment as `npm test`. Test clients must never fall
// through to the person's ~/.cafe, their running daemon or their local credentials, so the
// isolation lives here (the config runs in the main process before any worker is forked, and
// workers inherit process.env). scripts/test.mjs sets CAFE_TEST_ISOLATED after doing the same.
if (process.env.CAFE_TEST_ISOLATED !== "1") {
  process.env.CAFE_HOME = mkdtempSync(join(tmpdir(), "cafe-test-"));
  process.env.CAFE_DAEMON = "127.0.0.1:1";
  process.env.CAFE_TEST_ISOLATED = "1";
}
delete process.env.CAFE_TOKEN;
// Round 160: the CLI reads its caller from these (packages/cli/src/caller.ts). A run from inside
// Codex or Claude Code must test the plain-terminal defaults; caller tests set them explicitly.
for (const name of AGENT_HOST_MARKERS) delete process.env[name];

// #265: files that spawn real child processes (the CLI, `pi`, TLS tooling, bridges) are the ones
// whose budgets broke when they shared the machine with ~200 in-process daemon tests. They run as
// their own group, after the in-process group and with fewer workers, so a full run is
// reproducible at the default concurrency. A new test that spawns a process belongs here.
const PROCESS_TESTS = [
  "agent-hosts", "assignment-receipt-recovery", "attachments", "b2-record-publication", "background-session", "bridge", "caller-agent", "caller-defaults", "cli-follow-timeout", "cli-issue-followups", "first-run-hints", "key-file", "leftover-processes", "cli-init", "cli-usage-errors", "cli", "codex-engine",
  "codex-tui", "commands", "config-keys", "connector", "daemon-ownership", "daemon-writer-lease", "doctor", "forget-host-cli",
"host-names-cli", "lan-https", "maintenance-lock", "maintenance-wait", "release-route", "release-stage", "handover-exec", "release-contract", "release-tar", "mcp-retired", "member-restart", "orca-handoff", "readonly-runtime", "self-reload-runtime", "self-replace", "service-job-lock", "supervisor", "team-path-cli", "team-start-preview-round200", "team-worker-permissions", "tls-cli",
  "tls-multi-address", "update", "v4-30-started", "v4-31-cli",
].map((name) => `tests/${name}.test.ts`);

// T4 (#319): scripts/test.mjs picks each group's worker count from the current load (never above
// the ceilings below) and passes it here, so the two groups keep their relative sizes. Without it
// (`npx vitest run`) the ceilings apply.
const workers = (name: string, ceiling: number | string) => Number(process.env[name]) || ceiling;

// T5 (#319): scripts/test.mjs asks for a JSON report next to the default output, to know which
// files and tests failed and rerun only those.
const JSON_OUT = process.env.CAFE_TEST_JSON_OUT;

export default defineConfig({
  // The Web render tests (tests/*.test.tsx) sit under the root tsconfig, which has no `jsx` setting;
  // use React 19's automatic runtime like packages/web does.
  oxc: { jsx: { runtime: "automatic" } },
  test: {
    // #265: the default output plus one line per failed test with its duration and budget.
    reporters: ["default", "./scripts/vitest-budget-reporter.ts", ...(JSON_OUT ? [["json", { outputFile: JSON_OUT }] as const] : [])],
    testTimeout: Math.round(20_000 * TIME_SCALE),
    // Test daemons must not answer or search mDNS on the real LAN; tests/discovery.test.ts opts back in.
    // The shortest test lease (tests/helpers.ts SHORT) is 200 ms × 3 = 600 ms; without this hook a
    // Bridge's default 30 s keepAlive interval loses any Order that takes longer than the lease (#6).
    // CAFE_TEST_TIME_SCALE (set in scripts/test.mjs on busy machines) enlarges every FAST timer
    // and the heartbeat hook together so sub-second races do not flake under load (#235).
    env: {
      CAFE_DISCOVERY: "0",
      CAFE_HEARTBEAT_INTERVAL_MS: String(Math.round(200 * TIME_SCALE)),
      CAFE_TEST_TIME_SCALE: String(TIME_SCALE),
    },
    projects: [
      {
        extends: true,
        test: {
          name: "in-process",
          // Web render tests are .tsx and pick happy-dom per file (`// @vitest-environment happy-dom`).
          include: ["tests/**/*.test.ts", "tests/**/*.test.tsx", "packages/*/test/**/*.test.ts"],
          exclude: PROCESS_TESTS,
          sequence: { groupOrder: 0 },
          // ~130 files run sub-second daemon timers; at one worker per core a busy machine (another
          // session, an IDE build) turned their races into a different red set on every run.
          maxWorkers: workers("CAFE_TEST_MAX_WORKERS_IN_PROCESS", "50%"),
        },
      },
      {
        extends: true,
        test: {
          name: "process",
          include: PROCESS_TESTS,
          sequence: { groupOrder: 1 },
          maxWorkers: workers("CAFE_TEST_MAX_WORKERS_PROCESS", 4),
        },
      },
    ],
  },
});
