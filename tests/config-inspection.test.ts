import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { tempDir, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();
const cli = fileURLToPath(new URL("../packages/cli/bin/cafe.js", import.meta.url));
const run = (home: string, ...args: string[]) => promisify(execFile)(process.execPath, [cli, "config", "get", ...args], {
  env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: "", CAFE_TOKEN: "" }, timeout: 8000,
}).then(({ stdout, stderr }) => ({ rc: 0, stdout, stderr }), (e) => ({ rc: e.code, stdout: e.stdout as string, stderr: e.stderr as string }));
const fixture = (text: string) => {
  const home = tempDir(cleanup, "cafe-config-inspection-");
  const path = join(home, "config.yml");
  writeFileSync(path, text);
  return { home, path };
};

it("reports an invalid sibling through the same config error in text and JSON", async () => {
  const text = "host: test\nrouter: {timeoutMs: -5}\n";
  const { home, path } = fixture(text);
  const json = await run(home, "port", "--json");
  expect(json.rc).toBe(1);
  expect(JSON.parse(json.stdout)).toMatchObject({ error: "bad_config", message: `${path}: router.timeoutMs -5: Number must be greater than 0`, next: `fix router.timeoutMs in ${path}, then retry` });
  const plain = await run(home);
  expect(plain.rc).toBe(1);
  expect(plain.stderr.trim().split("\n")).toEqual([
    `cafe: bad_config: ${path}: router.timeoutMs -5: Number must be greater than 0`,
    `next: fix router.timeoutMs in ${path}, then retry`,
  ]);
  expect(readFileSync(path, "utf8")).toBe(text);
  writeFileSync(path, "host: test\nrouter: {timeoutMs: 5000}\n");
  expect(await run(home, "port", "--json")).toMatchObject({ rc: 0, stdout: "4777\n" });
});

it("reads a recoverable YAML value without printing parser warnings", async () => {
  const text = "host: !label sample-host\n";
  const { home, path } = fixture(text);
  const r = await run(home, "host");
  expect(r).toEqual({ rc: 0, stdout: "sample-host\n", stderr: "" });
  expect(readFileSync(path, "utf8")).toBe(text);
});

it("reports a broken YAML location without dumping the source line", async () => {
  const { home, path } = fixture("router: [fake-private-fixture\n");
  const r = await run(home, "--json");
  expect(r.rc).toBe(1);
  expect(JSON.parse(r.stdout)).toMatchObject({ error: "bad_config", message: expect.stringContaining(`${path}: invalid YAML (line `), next: `fix the YAML in ${path}, then retry` });
  expect(r.stdout).not.toContain("fake-private-fixture");
});

it("does not echo a string misplaced into a numeric field", async () => {
  const { home, path } = fixture("port: fake-private-fixture\n");
  const r = await run(home, "port", "--json");
  expect(r.rc).toBe(1);
  expect(JSON.parse(r.stdout)).toMatchObject({ error: "bad_config", message: expect.stringContaining(`${path}: port:`) });
  expect(r.stdout).not.toContain("fake-private-fixture");
});

it("reports a malformed legacy Root for inspection but still reads a valid other key", async () => {
  const { home, path } = fixture("root: 'bad saved address'\nport: 4781\n");
  for (const keys of [[], ["root"]]) {
    const r = await run(home, ...keys, "--json");
    expect(r.rc).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ error: "bad_config", message: expect.stringContaining(`${path}: root:`), next: "cafe root set <host:port>" });
  }
  expect(await run(home, "port", "--json")).toMatchObject({ rc: 0, stdout: "4781\n" });
});

it("keeps token redaction, reveal, unset keys and missing homes read-only", async () => {
  const text = "host: test\ntoken: fixture-token\n";
  const { home, path } = fixture(text);
  const redacted = await run(home, "--json");
  expect(redacted.rc).toBe(0);
  expect(redacted.stdout).not.toContain("fixture-token");
  expect(JSON.parse((await run(home, "--json", "--reveal")).stdout)).toMatchObject({ token: "fixture-token" });
  expect(await run(home, "root")).toMatchObject({ rc: 0, stdout: "(not set)\n" });
  expect(readFileSync(path, "utf8")).toBe(text);
  const empty = tempDir(cleanup, "cafe-config-inspection-empty-");
  const result = await run(empty, "--json");
  expect(result.rc).toBe(1);
  expect(existsSync(join(empty, "config.yml"))).toBe(false);
});
