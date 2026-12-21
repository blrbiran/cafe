import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "../packages/daemon/src/config.ts";
import { acquireSidecarLock } from "../packages/daemon/src/writer-lease.ts";
import { runCafe } from "./cli-runner.ts";
import { tempDir, useCleanup, waitFor } from "./helpers.ts";
import { rootChild } from "./harness/pair.ts";

const cleanup = useCleanup();

it("does not change a stopped Home on an invalid display name or alias", async () => {
  const home = tempDir(cleanup);
  const path = join(home, "config.yml");
  const config = "host: desk\nport: 0\n";
  writeFileSync(path, config);
  const cli = (verb: string, value: string) => runCafe(["host", verb, value, "--json"], { home, env: { CAFE_DAEMON: "" } });
  for (const [verb, name] of [["rename", " "], ["rename", "bad@name"], ["alias", "has space"], ["alias", "研发机"], ["alias", "bad@name"]] as const) {
    const result = await cli(verb, name);
    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ error: "bad_request" });
    expect(readFileSync(path, "utf8")).toBe(config);
  }
});

it("uses the same name rules through config set, without letting it erase old aliases", async () => {
  const home = tempDir(cleanup);
  const path = join(home, "config.yml");
  const original = "host: desk\nport: 0\ndisplayName: old-desk\nlegacyAliases: [older-desk]\n";
  writeFileSync(path, original);
  const set = (key: string, value: string) => runCafe(["config", "set", key, value, "--json"], { home, env: { CAFE_DAEMON: "" } });
  for (const [key, value] of [["displayName", "bad@name"], ["displayName", ""], ["legacyAliases", ""]] as const) {
    expect((await set(key, value)).status).toBe(1);
    expect(readFileSync(path, "utf8")).toBe(original);
  }
  const result = await set("displayName", "  研发 电脑  ");
  expect(result.status, result.stderr || result.stdout).toBe(0);
  expect(loadConfig(home)).toMatchObject({ displayName: "研发 电脑", legacyAliases: ["older-desk", "old-desk"] });
});

it("renames a stopped Home without losing previous names and removes a malformed saved alias", async () => {
  const home = tempDir(cleanup);
  writeFileSync(join(home, "config.yml"), "host: desk\nport: 0\ndisplayName: old-desk\naliases: [existing, ' bad@name ']\nlegacyAliases: [older-desk]\n");
  const cli = (verb: string, name: string) => runCafe(["host", verb, name, "--json"], { home, env: { CAFE_DAEMON: "" } });
  for (const [verb, name] of [["rename", "  研发 电脑  "], ["rename", "42"], ["alias", " lab_1.local "], ["unalias", " bad@name "]] as const) {
    const result = await cli(verb, name);
    expect(result.status, result.stderr).toBe(0);
  }
  expect(loadConfig(home)).toMatchObject({
    displayName: "42", aliases: ["existing", "lab_1.local"], legacyAliases: ["older-desk", "old-desk"],
  });
});

it.each(["explicit target", "unresponsive local daemon"])("does not fall back to offline edits for an %s", async (scenario) => {
  const home = tempDir(cleanup);
  const path = join(home, "config.yml");
  const config = "host: desk\nport: 0\naliases: [existing]\n";
  writeFileSync(path, config);
  if (scenario === "unresponsive local daemon") writeFileSync(join(home, "daemon.lock"), String(process.pid));
  const result = await runCafe(["host", "unalias", "existing", "--json"], {
    home, env: { CAFE_DAEMON: scenario === "explicit target" ? "127.0.0.1:1" : "" },
  });
  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout).toContain('"error":"daemon_unreachable"');
  expect(readFileSync(path, "utf8")).toBe(config);
});

it("does not write from the CLI while another process owns the configuration edit", async () => {
  const home = tempDir(cleanup);
  const path = join(home, "config.yml");
  const original = "host: desk\nport: 0\n";
  writeFileSync(path, original);
  const release = acquireSidecarLock(home, "config-lock.db", "test config lock")!;
  const edit = () => runCafe(["config", "set", "retention.days", "17", "--json"], { home, env: { CAFE_DAEMON: "" } });
  try {
    const result = await edit();
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ error: "config_busy" });
    expect(readFileSync(path, "utf8")).toBe(original);
  } finally { release(); }
  expect((await edit()).status).toBe(0);
  expect(loadConfig(home).retention.days).toBe(17);
});

it("leaves the local file unchanged on an online name conflict", async () => {
  const { root, close } = await rootChild({ childHost: "pc1" });
  cleanup.push(close);
  await waitFor(() => !!loadConfig(root.home).knownDaemons.pc1);
  const path = join(root.home, "config.yml");
  const before = readFileSync(path, "utf8");
  const conflict = await runCafe(["host", "alias", "pc1", "--json"], { home: root.home, addr: root.addr });
  expect(conflict.status).toBe(1);
  expect(JSON.parse(conflict.stdout)).toMatchObject({ error: "conflict" });
  expect(readFileSync(path, "utf8")).toBe(before);
});
