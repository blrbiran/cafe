import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Supervisor } from "../packages/daemon/src/supervisor.ts";
import { barista, identity, startDaemon, tempDir, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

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
