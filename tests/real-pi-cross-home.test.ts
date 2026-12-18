import type { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FAST, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";
import { piAgentDir, startLoopModel, startPiMember } from "../scripts/pi-loop.ts";

/**
 * Cross-Home stop with the installed Pi (spec 2026-12-18 cross-Home rev.2), opt-in:
 *
 *   CAFE_REAL_PI=1 npx vitest run tests/real-pi-cross-home.test.ts     (PI_BIN to pick a binary)
 *
 * Three enrolled TLS Homes. A person asks on the owner Home; the front door and dev are headless Pi
 * members of the worker Home, driven by a scripted loopback model (no paid model). front delegates to
 * dev on its own Home, so dev's Order is created by the worker Home under the owner's task; dev runs
 * a long command. The person stops the task on the owner Home.
 */
const cleanup = useCleanup();
const OWNER = "f".repeat(64);

it.skipIf(!process.env.CAFE_REAL_PI)("a stop on the asking Home interrupts Pi members working on another Home", async () => {
  const temp = tempDir(cleanup, "cafe-real-xhome-");
  const home = (host: string) => { const dir = join(temp, host); mkdirSync(dir); return dir; };
  const model = await startLoopModel();
  cleanup.push(() => model.close());
  const root = await startDaemon("rx-hub", { mode: "root", home: home("root"), config: { security: { mode: "tls", tls: { port: 0 } } } });
  cleanup.push(root.stop);
  const timing = { ...FAST, unicastDeadlineMs: 120_000, linkConnectTimeoutMs: 2000 };
  const owner = await startEnrolledChild(root, "rx-owner", { home: home("owner"), timing });
  cleanup.push(owner.stop);
  const worker = await startEnrolledChild(root, "rx-worker", { home: home("worker"), timing });
  cleanup.push(worker.stop);
  const agentDir = piAgentDir(temp, model.port);
  const members: ChildProcess[] = ["front", "dev"].map((name) => startPiMember(temp, name, agentDir, worker.addr, worker.home));
  cleanup.push(() => { for (const m of members) if (m.exitCode === null) m.kill("SIGKILL"); });
  await waitFor(() => ["front", "dev"].every((n) => owner.daemon.registry.all().some((r) => r.name === n && r.toolFeatures?.includes("order-start"))), 60_000);

  const res = await fetch(`http://${owner.addr}/api/orders`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": OWNER }, body: JSON.stringify({ body: "build the parser", to: "front" }) });
  expect(res.status).toBe(200);
  const task = await res.json() as { threadId: string; orderId: string };
  await waitFor(() => model.sleeping(), 60_000);
  // dev's Order was created on the worker Home and carries the owner's task.
  const child = worker.daemon.store.threads.listByParent(task.threadId, 10)[0]!;
  expect(worker.daemon.metaOf(child.threadId)?.task).toEqual({ threadId: task.threadId, orderId: task.orderId, host: owner.daemon.host });
  expect(worker.daemon.metaOf(child.threadId)?.from.host).toBe(worker.daemon.host);

  model.stopped = true;
  const stop = await fetch(`http://${owner.addr}/api/threads/${task.threadId}/orders/${task.orderId}/stop`, { method: "POST", headers: { "x-cafe-order-owner": OWNER } });
  expect(stop.status).toBe(200);
  await waitFor(() => !model.sleeping(), 20_000);
  await waitFor(() => worker.daemon.closingEvent(child.threadId, child.orderId)?.event.type === "order.closed", 20_000);
  expect(worker.daemon.closingEvent(child.threadId, child.orderId)?.event).toMatchObject({ status: "cancelled" });
  await waitFor(() => owner.daemon.taskStopOf(task.threadId, task.orderId)?.state === "stopped", 30_000);
  await new Promise((r) => setTimeout(r, 3_000));
  expect(model.calls.frontAfterStop).toBe(0);
}, 180_000);
