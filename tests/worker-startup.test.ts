import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { AgentRecord } from "@cafe/protocol";
import * as processStart from "../packages/daemon/src/proc/processStart.ts";
import { Supervisor } from "../packages/daemon/src/supervisor.ts";
import { barista, identity, startDaemon, tempDir, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

function deferredGroup() {
  let resolve!: (pid: number | undefined) => void;
  const promise = new Promise<number | undefined>((done) => { resolve = done; });
  return { promise, resolve };
}

function runningGuards() {
  const home = tempDir(cleanup);
  const pi = join(home, "pi");
  writeFileSync(pi, `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`, { mode: 0o700 });
  const supervisor = new Supervisor({ home, daemonAddr: "127.0.0.1:1", piBin: pi, graceMs: 100 });
  cleanup.push(() => supervisor.shutdown());
  return { supervisor, start(name: string) {
    const dir = join(home, name);
    mkdirSync(dir);
    writeFileSync(join(dir, ".cafe"), `name: ${name}\n`);
    return supervisor.start({ dir, access: "workspace-write" })[0]!;
  } };
}

function registration(name: string, pid: number): AgentRecord {
  return {
    ...identity(name, { agent: "pi", supervisedSession: true, pid }),
    agentId: name, address: `${name}#1@fixture`, host: "fixture", status: "idle",
    registeredAt: 1, lastSeenAt: 1, aliases: [], legacyAliases: [],
  };
}

it("does not let the old connection's lookup replace the new connection's readiness", async () => {
  const { supervisor, start } = runningGuards();
  const { pid } = start("one");
  let current = true;
  const group = deferredGroup();
  const os = vi.spyOn(processStart, "readProcessGroup").mockReturnValueOnce(group.promise).mockResolvedValueOnce(pid);
  cleanup.push(() => { os.mockRestore(); });
  const earlier = registration("earlier", pid!);
  const later = registration("later", pid!);
  const pending = supervisor.observeRegistration(earlier, () => current, () => current);
  try {
    expect(os).toHaveBeenCalledOnce();
    current = false;
    await supervisor.observeRegistration(later, () => true, () => true);
    expect(supervisor.list()[0]?.startup).toEqual({ phase: "online", address: later.address });
  } finally {
    group.resolve(pid!);
    await pending;
  }
  expect(supervisor.list()[0]?.startup).toEqual({ phase: "online", address: later.address });
});

it("cannot attach old registration evidence to a guard born during the lookup", async () => {
  const { supervisor, start } = runningGuards();
  const original = start("original");
  const group = deferredGroup();
  const os = vi.spyOn(processStart, "readProcessGroup").mockReturnValueOnce(group.promise);
  cleanup.push(() => { os.mockRestore(); });
  const pending = supervisor.observeRegistration(registration("original", original.pid!), () => true, () => true);
  try {
    expect(os).toHaveBeenCalledOnce();
    expect(supervisor.stop(original.dir)).toBe(1);
    group.resolve(start("replacement").pid);
  } finally {
    group.resolve(undefined);
    await pending;
  }
  expect(supervisor.list()).toMatchObject([{ startup: { phase: "starting" }, running: true }]);
});

it("labels a supervised worker online only with a current registration from its own guard", async () => {
  const d = await startDaemon("worker-startup");
  cleanup.push(d.stop);
  const dir = tempDir(cleanup);
  writeFileSync(join(dir, ".cafe"), "name: guarded\n");
  const start = join(dir, "register");
  const end = join(dir, "disconnect");
  const pi = join(dir, "pi");
  const clientModule = new URL("../packages/protocol/src/client.ts", import.meta.url).href;
  writeFileSync(pi, `#!${process.execPath}
const { existsSync } = require("node:fs");
const timer = setInterval(async () => {
  if (!existsSync(${JSON.stringify(start)})) return;
  clearInterval(timer);
  const { CafeClient } = await import(${JSON.stringify(clientModule)});
  const c = new CafeClient({ daemon: ${JSON.stringify(d.addr)} });
  await c.connect({ ...${JSON.stringify(identity("guarded", { agent: "pi", cwd: dir }))}, pid: process.pid });
  const watching = setInterval(() => {
    if (existsSync(${JSON.stringify(end)})) { c.close(); clearInterval(watching); }
  }, 25);
  setInterval(() => {}, 1000);
}, 25);
`);
  chmodSync(pi, 0o755);
  const supervisor = new Supervisor({ home: d.home, daemonAddr: d.addr, piBin: pi, graceMs: 100 });
  d.daemon.supervisor = supervisor;
  cleanup.push(() => supervisor.shutdown());
  const row = () => supervisor.list()[0];
  supervisor.start({ dir, access: "workspace-write" });
  const standalone = await barista(d.addr, identity("standalone", { agent: "pi", cwd: dir, pid: process.pid }));
  cleanup.push(() => standalone.client.close());
  expect(row()?.startup).toEqual({ phase: "starting" });
  writeFileSync(start, "");
  await expect.poll(() => row()?.startup, { timeout: 5000 }).toMatchObject({ phase: "online", address: "guarded#1@worker-startup" });
  writeFileSync(end, "");
  await expect.poll(() => row()?.startup, { timeout: 5000 }).toEqual({ phase: "starting" });
});
