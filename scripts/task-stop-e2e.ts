// #410 end-to-end check with the installed Pi and a local scripted model (no paid model).
//
//   node scripts/task-stop-e2e.ts            # uses `pi` on PATH
//   PI_BIN=/path/to/pi node scripts/task-stop-e2e.ts
//
// A person asks the front door; its model delegates to dev; dev's model runs a long bash command.
// The person stops the task. Passes when dev's run is aborted (its command process is gone), the
// task reads Stopped, and the front door's model is never asked again. Everything lives in a
// throwaway directory: Cafe home, Pi agent directory, member directories. The cross-Home variant is
// tests/real-pi-cross-home.test.ts (CAFE_REAL_PI=1).
import { spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDaemon } from "../packages/daemon/src/index.ts";
import { PI, piAgentDir, startLoopModel, startPiMember } from "./pi-loop.ts";

const OWNER = "e".repeat(64);
const root = mkdtempSync(join(tmpdir(), "cafe-stop-e2e-"));
const log = (m: string) => console.log(`[e2e] ${m}`);
const children: ChildProcess[] = [];
let failures = 0;
const check = (ok: boolean, what: string) => { log(`${ok ? "PASS" : "FAIL"} ${what}`); if (!ok) failures++; };
const model = await startLoopModel();
const sleeping = () => model.sleeping();

async function waitFor(fn: () => boolean | Promise<boolean>, ms: number, what: string): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 200)); }
  log(`timed out: ${what}`);
  return false;
}

try {
  const modelPort = model.port;
  const agentDir = piAgentDir(root, modelPort);

  const home = join(root, "cafe");
  mkdirSync(home);
  writeFileSync(join(home, "config.yml"), "host: e2e\nmode: root\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
  const daemon = await runDaemon({ home, bind: "127.0.0.1", port: 0, noSupervisor: true, log: () => {} });
  const addr = `127.0.0.1:${daemon.server.port}`;
  log(`daemon ${addr}, model :${modelPort}, ${spawnSync(PI, ["--version"], { encoding: "utf8" }).stdout.trim()}`);

  for (const name of ["front", "dev"]) children.push(startPiMember(root, name, agentDir, addr, home));
  const registered = await waitFor(() => ["front", "dev"].every((n) => daemon.daemon.registry.all().some((r) => r.name === n && r.toolFeatures?.includes("order-start"))), 30_000, "both members registered");
  check(registered, "front and dev registered as managed sessions");

  const res = await fetch(`http://${addr}/api/orders`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": OWNER }, body: JSON.stringify({ body: "build the parser", to: "front" }) });
  const task = await res.json() as { threadId: string; orderId: string };
  check(res.status === 200, "the person's request was accepted");
  check(await waitFor(sleeping, 30_000, "dev started its command"), "front delegated and dev's command is running");
  const child = daemon.daemon.store.threads.listByParent(task.threadId, 10)[0];
  check(!!child && JSON.stringify(daemon.daemon.metaOf(child.threadId)?.task) === JSON.stringify({ threadId: task.threadId, orderId: task.orderId, host: daemon.daemon.host }), "dev's Order carries the task");

  model.stopped = true;
  const stop = await fetch(`http://${addr}/api/threads/${task.threadId}/orders/${task.orderId}/stop`, { method: "POST", headers: { "x-cafe-order-owner": OWNER } });
  log(`stop answered ${stop.status} ${JSON.stringify(await stop.json())}`);
  check(await waitFor(() => !sleeping(), 15_000, "dev's command ended"), "dev's running command was interrupted");
  check(await waitFor(() => daemon.daemon.taskStopOf(task.threadId, task.orderId)?.state === "stopped", 15_000, "task reads stopped"), `task reads Stopped (${JSON.stringify(daemon.daemon.taskStopOf(task.threadId, task.orderId))})`);
  await new Promise((r) => setTimeout(r, 3_000));
  check(model.calls.frontAfterStop === 0, `the front door was not woken after the stop (model calls after stop: ${model.calls.frontAfterStop})`);
  const again = await fetch(`http://${addr}/api/orders`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": OWNER }, body: JSON.stringify({ body: "follow-up", to: "dev", parentOrderId: task.orderId, parentThreadId: task.threadId }) });
  check(again.status !== 200, `new linked work in the stopped task is refused (${again.status})`);
  for (const c of children) c.kill("SIGTERM");
  await daemon.stop();
} finally {
  for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
  model.close();
  rmSync(root, { recursive: true, force: true });
}
log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exitCode = failures ? 1 : 0;
