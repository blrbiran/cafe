import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runDoctor } from "../packages/cli/src/doctor.ts";
import { loadConfig, setConfigValue } from "../packages/daemon/src/config.ts";
import { assertDaemonAddress } from "../packages/daemon/src/net/addresses.ts";
import { startDaemon, tempDir, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

it.each(["", "   ", "\n\t\n"])("#534: a blank message (%j) is refused at the API before anything exists", async (body) => {
  const d = await startDaemon("blank", { mode: "root" });
  cleanup.push(d.stop);
  for (const kind of ["order", "notice"]) {
    const res = await fetch(`http://${d.addr}/api/orders`, { method: "POST", headers: { "x-cafe-order-owner": "a".repeat(64), "content-type": "application/json" }, body: JSON.stringify({ body, kind, to: "anyone" }) });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "empty_body", message: expect.stringContaining("next: ") });
  }
  expect(d.daemon.store.threads.list(10)).toEqual([]);
});

it("#538: --all lists every channel that exists, also a hidden one without a Thread", async () => {
  const d = await startDaemon("chan", { mode: "root" });
  cleanup.push(d.stop);
  d.daemon.setChannelHidden("typo", true);
  expect(d.daemon.channels({ all: true })).toContainEqual(expect.objectContaining({ name: "typo", threads: 0, hidden: true }));
  expect(d.daemon.channels().map((c) => c.name)).not.toContain("typo");
  expect(d.daemon.channelThreads("typo").exists).toBe(true);
  d.daemon.setChannelHidden("typo", false);
  expect(d.daemon.channels({ all: true }).map((c) => c.name)).not.toContain("typo");
});

it("#537: machine addresses are not set by hand in config, and a bad one in the file is named", () => {
  const home = tempDir(cleanup);
  for (const key of ["knownDaemons.pc1", "pinnedDaemons.pc1"]) {
    expect(() => setConfigValue(key, "10.0.0.2:4777", home)).toThrow(/next: cafe host address/);
  }
  for (const good of ["10.0.0.2:4777", "ws://10.0.0.2:4777", "wss://pc.local:4778", "wss://[::1]:4778"]) {
    writeFileSync(join(home, "config.yml"), `knownDaemons:\n  pc1: "${good}"\n`);
    expect(loadConfig(home).knownDaemons.pc1).toBe(good);
  }
  // An older release saved what a person typed; that Home must still start.
  writeFileSync(join(home, "config.yml"), 'pinnedDaemons:\n  pc1: "10.0.0.2:4777?"\n');
  expect(loadConfig(home).pinnedDaemons.pc1).toBe("10.0.0.2:4777?");
  expect(assertDaemonAddress(" 10.0.0.2:4777? ")).toBe("10.0.0.2:4777");
  writeFileSync(join(home, "config.yml"), "pinnedDaemons:\n  pc1: not an address\n");
  expect(() => loadConfig(home)).toThrow(/pinnedDaemons\.pc1: expected the address of a machine/);
});

it("doctor without a daemon still names a setting cafe does not know", async () => {
  const home = tempDir(cleanup);
  writeFileSync(join(home, "config.yml"), "atachments: {}\n");
  const { checks } = await runDoctor({ base: "http://127.0.0.1:1", home, cwd: home, userHome: home, verifyHome: home });
  expect(checks).toContainEqual(expect.objectContaining({ name: "config-keys", level: "warn", detail: expect.stringContaining("atachments") }));
});
