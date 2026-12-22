import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { tempDir, useCleanup } from "./helpers.ts";
import { loadConfig, setConfigValue } from "../packages/daemon/src/config.ts";
import { runDaemon } from "../packages/daemon/src/index.ts";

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

it("initializes an existing standalone config's missing credential exactly once, not on reads", async () => {
  const text = "host: fixture\nport: 0\nsecurity: {mode: plaintext}\n";
  const { home, path } = fixture(text);
  expect(loadConfig(home).token).toBeUndefined();
  expect(loadConfig(home).token).toBeUndefined();
  expect(readFileSync(path, "utf8")).toBe(text);

  const start = () => runDaemon({ home, noSupervisor: true, log() {} });
  const first = await start();
  let token: string | undefined;
  try {
    token = JSON.parse((await run(home, "token", "--json")).stdout);
    expect(token).toMatch(/^[a-f0-9]{32}$/);
    expect(await (await fetch(`http://127.0.0.1:${first.server.port}/api/settings`)).json()).toMatchObject({ token });
  } finally { await first.stop(); }
  const second = await start();
  try {
    expect(await (await fetch(`http://127.0.0.1:${second.server.port}/api/settings`)).json()).toMatchObject({ token });
  } finally { await second.stop(); }
});

it.each(["", "   ", "TOKEN", "literal-with-trailing-space "])("rejects an unusable token edit without changing any config bytes", (token) => {
  const text = "host: fixture\ntoken: keep-this-token\n";
  const { home, path } = fixture(text);
  expect(() => setConfigValue("token", token, home)).toThrow(expect.objectContaining({ code: "bad_config_value" }));
  expect(readFileSync(path, "utf8")).toBe(text);
});

it.each([
  ["host", "bad host"], ["host", "a@b"], ["host", ""],
  ["advertise", "bad address"], ["advertise", "https://desk"], ["advertise", "desk:99999"],
  ["security.tls.caFingerprint", "bad fingerprint"], ["security.tls.rootHostId", "not-an-id"],
  ["security.tls.sans", '["fe80::1%eth0"]'],
])("rejects %s = %s before saving the config", (key, value) => {
  const text = "host: fixture\ntoken: keep-this-token\n";
  const { home, path } = fixture(text);
  expect(() => setConfigValue(key, value, home)).toThrow(expect.objectContaining({ code: "bad_config_value" }));
  expect(readFileSync(path, "utf8")).toBe(text);
});

it("accepts TLS configuration that can actually be used", () => {
  const { home } = fixture("host: fixture\ntoken: keep-this-token\n");
  expect(setConfigValue("advertise", "[2001:db8::7]:4810", home).advertise).toBe("[2001:db8::7]:4810");
  expect(setConfigValue("security.tls.sans", '["desk.example.com", "192.0.2.10", "2001:db8::7"]', home).security.tls.sans)
    .toEqual(["desk.example.com", "192.0.2.10", "2001:db8::7"]);
});

it("normalizes saved advertise without writing the file", () => {
  const text = 'advertise: "desk.local:4777 "\n';
  const { home, path } = fixture(text);
  expect(loadConfig(home).advertise).toBe("desk.local:4777");
  expect(readFileSync(path, "utf8")).toBe(text);
});

it("repairs an invalid saved token through the ordinary CLI when the daemon is stopped", async () => {
  const { home, path } = fixture('host: fixture\nport: 0\ntoken: "TOKEN"\n');
  const call = () => promisify(execFile)(process.execPath, [cli, "config", "set", "token", "fixture-replacement", "--json"], {
    env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: "", CAFE_TOKEN: "" }, timeout: 8000,
  });
  await expect(call().then(({ stdout }) => JSON.parse(stdout), (error: { stdout: string }) => JSON.parse(error.stdout)))
    .resolves.toMatchObject({ applied: false });
  expect(readFileSync(path, "utf8")).toContain("token: fixture-replacement");
});

it("diagnoses a malformed saved CA pin without repeating it", async () => {
  const { home } = fixture('security: {tls: {caFingerprint: "fake-private-fixture"}}\n');
  const rc = await run(home, "--json");
  expect(rc.rc).toBe(1);
  expect(JSON.parse(rc.stdout)).toMatchObject({ error: "bad_config", message: expect.stringContaining("security.tls.caFingerprint") });
  expect(rc.stdout).not.toContain("fake-private-fixture");
});

it("names the unusable custom CA field without printing the filesystem error", async () => {
  const h = tempDir(cleanup, "cafe-ca-diagnostic-");
  const privatePath = join(h, "fixture-opaque-path");
  writeFileSync(privatePath, "not a directory");
  writeFileSync(join(h, "config.yml"), JSON.stringify({ host: "fixture", mode: "root", port: 0, token: "t0k", security: { tls: { port: 0, ca: join(privatePath, "ca.crt") } } }));
  await expect(runDaemon({ home: h, noSupervisor: true, log() {} }).then(async (d) => { await d.stop(); })).rejects.toMatchObject({
    code: "bad_config", message: expect.stringMatching(/^security\.tls\.ca: [^\n]+\nnext:/),
  });
});

it("does not generate a replacement network credential in an enrolled Home", () => {
  const text = "host: fixture\nroot: 127.0.0.1:4788\nsecurity: {tls: {rootHostId: 01MAEV5MZYSRVS2YY5PABDAD0Z}}\n";
  const { home, path } = fixture(text);
  expect(() => loadConfig(home, { persist: true })).toThrow(expect.objectContaining({ code: "bad_config" }));
  expect(readFileSync(path, "utf8")).toBe(text);
});
