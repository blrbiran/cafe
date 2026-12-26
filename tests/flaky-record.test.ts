import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
// @ts-expect-error plain script without type declarations
import { failuresFromJson } from "../scripts/test-support.mjs";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function failure(root: string, message: string) {
  const report = join(root, "report.json");
  writeFileSync(report, JSON.stringify({ testResults: [{ name: join(root, "tests/some.test.ts"), status: "failed", assertionResults: [{ status: "failed", fullName: "waits", failureMessages: [message] }] }] }));
  return failuresFromJson(report, root)!.files[0]!.tests[0]!;
}
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "cafe-flaky-")); dirs.push(dir); return dir; };

it("names the line of the test that waited, not the helper that threw", () => {
  const root = scratch();
  expect(failure(root, `Error: waitFor timed out after 10000 ms\n    at waitFor (${root}/tests/helpers.ts:181:13)\n    at async ${root}/tests/some.test.ts:120:5\n    at async run (file://${root}/node_modules/vitest/x.js:1:2)`))
    .toEqual({ test: "waits", error: "Error: waitFor timed out after 10000 ms", at: "tests/some.test.ts:120" });
});

it("falls back to the nearest line of this repository, and to none", () => {
  const root = scratch();
  expect(failure(root, `Error: read ECONNRESET\n    at x (${root}/node_modules/ws/a.js:1:1)\n    at request (file://${root}/packages/daemon/src/server.ts:7:3)`).at).toBe("packages/daemon/src/server.ts:7");
  expect(failure(root, "Error: read ECONNRESET\n    at TCP.onStreamRead (node:internal/stream:1:1)")).toEqual({ test: "waits", error: "Error: read ECONNRESET" });
});
