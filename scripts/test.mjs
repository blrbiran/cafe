import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const vitest = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
const scratch = mkdtempSync(join(tmpdir(), "cafe-test-"));
const env = { ...process.env, CAFE_HOME: scratch, CAFE_DAEMON: "127.0.0.1:1", CAFE_DISCOVERY: "0", CAFE_TEST_ISOLATED: "1" };
delete env.CAFE_TOKEN;
// #235: under a heavy load or a constrained CI box, callers can pass CAFE_TEST_TIME_SCALE=2 (or
// higher) to enlarge every FAST timer and the heartbeat hook together instead of chasing flakes.
{
  const scale = Math.max(1, Number(env.CAFE_TEST_TIME_SCALE) || 1);
  env.CAFE_TEST_TIME_SCALE = String(scale);
  env.CAFE_HEARTBEAT_INTERVAL_MS = String(Math.round(200 * scale));
}

// Test clients must never fall through to the user's running daemon or local credentials.
const result = spawnSync(process.execPath, [vitest, "run", "--attachmentsDir", join(scratch, "attachments"), ...process.argv.slice(2)], {
  env,
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
