import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { OrderHandle } from "@cafe/protocol/client";
import { SCHEMA_VERSION } from "../packages/daemon/src/store.ts";
import { barista, identity, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";

/**
 * #410: stop a whole task on one Home. A person asks the front door; the front door delegates to a
 * developer who is still working; the person stops the task.
 */
const cleanup = useCleanup();
const OWNER = "a".repeat(64);

async function team(name: string, home?: string) {
  const d = await startDaemon(name, home ? { home } : {});
  cleanup.push(d.stop);
  const held: OrderHandle[] = [];
  const dev = await barista(d.addr, identity("dev"), async (h) => { await h.ack(); held.push(h); await new Promise(() => {}); });
  cleanup.push(() => dev.client.close());
  let delegation: { threadId: string; orderId: string } | undefined;
  const front = await barista(d.addr, identity("front"), async (h) => {
    await h.ack();
    delegation = await front.client.ask({ body: "implement it", to: "dev", parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
    await h.reply("delegated to dev");
  });
  cleanup.push(() => front.client.close());
  const post = async (path: string, body: unknown, key = OWNER) => {
    const res = await fetch(`http://${d.addr}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": key }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const created = await post("/api/orders", { body: "build the parser", to: "front" });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const root = created.body as { threadId: string; orderId: string };
  await waitFor(() => !!delegation && held.length === 1);
  return { d, root, delegation: delegation!, held, front, dev, post };
}

it("stamps delegated work with its task, stops it, and refuses new work in it", async () => {
  const { d, root, delegation, held, front, post } = await team("stop-basic");
  const child = d.daemon.metaOf(delegation.threadId)!;
  expect(child.task).toEqual({ threadId: root.threadId, orderId: root.orderId, host: d.daemon.host });

  // Someone else's credential cannot stop it.
  expect((await post(`/api/threads/${root.threadId}/orders/${root.orderId}/stop`, {}, "b".repeat(64))).body).toMatchObject({ error: "not_order_owner" });
  // #410: a stop is identified by its task; a caller-chosen operation ID is not an input.
  const stopped = await post(`/api/threads/${root.threadId}/orders/${root.orderId}/stop`, { operationId: "op-1" });
  expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
  const recorded = [...(d.daemon as unknown as { taskStops: Map<string, { operationId: string }> }).taskStops.values()];
  expect(recorded).toHaveLength(1);
  expect(recorded[0]!.operationId).toMatch(/^[0-9A-Z]{26}$/);
  await waitFor(() => d.daemon.closingEvent(delegation.threadId, delegation.orderId)?.event.type === "order.closed");
  expect(d.daemon.closingEvent(delegation.threadId, delegation.orderId)?.event).toMatchObject({ status: "cancelled" });
  expect(held[0]!.order.orderId).toBe(delegation.orderId);

  // The front door cannot start more work in the stopped task.
  await expect(front.client.ask({ body: "one more", to: "dev", parentOrderId: root.orderId, parentThreadId: root.threadId }))
    .rejects.toMatchObject({ code: "task_stopped" });
  // Repeating the stop returns the recorded one.
  const again = await post(`/api/threads/${root.threadId}/orders/${root.orderId}/stop`, {});
  expect(again.body).toMatchObject({ threadId: root.threadId, orderId: root.orderId, requestedAt: stopped.body.requestedAt });
  // dev and front are managed only when their extension says so; these scripted clients are not.
  expect(again.body.state).toBe("unconfirmed");
  expect(again.body.reasons).toEqual(expect.arrayContaining([{ code: "outside", who: expect.stringMatching(/^dev/) }, { code: "outside", who: expect.stringMatching(/^front/) }]));
  // #426: the Thread detail says what the list says (asynchronously: this daemon must keep answering).
  const { stdout } = await promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), "thread", root.threadId], {
    env: { ...process.env, CAFE_DAEMON: `http://${d.addr}`, CAFE_TOKEN: "t0k", CAFE_DISCOVERY: "0" }, timeout: 15_000,
  });
  expect(stdout).toContain(`stop requested for the task in ${root.threadId}`);
  expect(stdout).toMatch(/dev\S* cannot confirm it stopped/);
  expect(stdout).not.toContain("task status: awaiting_report");
  expect(stdout).toContain("order status: done");
  const { stdout: listed } = await promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), "threads"], {
    env: { ...process.env, CAFE_DAEMON: `http://${d.addr}`, CAFE_TOKEN: "t0k", CAFE_DISCOVERY: "0" }, timeout: 15_000,
  });
  const row = listed.split("\n").find((line) => line.includes(root.threadId));
  expect(row).toMatch(/^done\s/);
  expect(row).toContain("[task: stop unconfirmed]");
}, 30_000);

it("keeps naming who cannot confirm after they disconnect, and records that the effects ran", async () => {
  const { d, root, post, front, dev } = await team("stop-stable");
  const first = await post(`/api/threads/${root.threadId}/orders/${root.orderId}/stop`, {});
  front.client.close();
  dev.client.close();
  await waitFor(() => !d.daemon.registry.all().some((r) => r.name === "dev" || r.name === "front"));
  const later = d.daemon.taskStopOf(root.threadId, root.orderId)!;
  expect(later.reasons).toEqual(first.body.reasons);
  expect(later.reasons.every((r) => !r.who || /@/.test(r.who))).toBe(true);
  expect(Object.values(d.daemon.store.taskStops())[0]).toMatchObject({ applied: true });
}, 30_000);

it("keeps the stop across a restart, with the writer floor raised", async () => {
  const home = tempDir(cleanup, "cafe-stop-restart-");
  const { d, root, delegation, post, front, dev } = await team("stop-restart", home);
  await post(`/api/threads/${root.threadId}/orders/${root.orderId}/stop`, {});
  front.client.close();
  dev.client.close();
  await d.stop();
  const db = new DatabaseSync(join(home, "cafe.db"), { readOnly: true });
  try { expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION }); } finally { db.close(); }
  const again = await startDaemon("stop-restart", { home });
  cleanup.push(again.stop);
  expect(again.daemon.taskStopOf(delegation.threadId, delegation.orderId, undefined, true)).toMatchObject({ threadId: root.threadId, orderId: root.orderId });
}, 30_000);

it("joins an independent ask to the task only with delivery proof", async () => {
  const { d, root, delegation, dev } = await team("stop-provenance");
  const joined = await dev.client.ask({ body: "check the spec", to: "front", taskProvenance: { threadId: delegation.threadId, orderId: delegation.orderId } });
  expect(d.daemon.metaOf(joined.threadId)?.task).toEqual({ threadId: root.threadId, orderId: root.orderId, host: d.daemon.host });
  // A provenance-only parentOrderId (as MCP sends) never joins a task.
  const loose = await dev.client.ask({ body: "unrelated", to: "front", parentOrderId: delegation.orderId });
  expect(d.daemon.metaOf(loose.threadId)?.task).toBeUndefined();
  // The front door was never delivered dev's Order, so it cannot claim that task.
  const front2 = await barista(d.addr, identity("other"));
  cleanup.push(() => front2.client.close());
  const claimed = await front2.client.ask({ body: "sneak in", to: "dev", taskProvenance: { threadId: delegation.threadId, orderId: delegation.orderId } });
  expect(d.daemon.metaOf(claimed.threadId)?.task).toBeUndefined();
}, 30_000);

it.each([0, 1] as const)("#421: stopping turn %i only changes its exact task", async (stoppedTurn) => {
  const d = await startDaemon("stop-turns");
  cleanup.push(d.stop);
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  const hold = async (h: OrderHandle) => { await h.ack(); await held; };
  const devA = await barista(d.addr, identity("deva"), hold);
  const devB = await barista(d.addr, identity("devb"), hold);
  cleanup.push(() => devA.client.close(), () => devB.client.close(), release);
  const delegated: Array<{ threadId: string; orderId: string }> = [];
  let turn = 0;
  const front = await barista(d.addr, identity("front"), async (h) => {
    await h.ack();
    const to = ++turn === 1 ? "deva" : "devb";
    delegated.push(await front.client.ask({ body: `work for ${to}`, to, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId }));
    await h.reply(`delegated to ${to}`);
  });
  cleanup.push(() => front.client.close());
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`http://${d.addr}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": OWNER }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const a = (await post("/api/orders", { body: "task A", to: "front" })).body as { threadId: string; orderId: string };
  await waitFor(() => delegated.length === 1 && d.daemon.metaOf(a.threadId)?.status === "done");
  const b = await post("/api/orders", { body: "task B", to: "front", threadId: a.threadId });
  expect(b.status, JSON.stringify(b.body)).toBe(200);
  await waitFor(() => delegated.length === 2 && d.daemon.metaOf(a.threadId)?.status === "done");
  expect(d.daemon.metaOf(delegated[1]!.threadId)?.task).toMatchObject({ orderId: b.body.orderId });

  const [stopping, untouched] = stoppedTurn === 0 ? [a.orderId, b.body.orderId] : [b.body.orderId, a.orderId];
  const stopped = await post(`/api/threads/${a.threadId}/orders/${stopping}/stop`, {});
  expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
  const who = (stopped.body.reasons as Array<{ who?: string }>).map((r) => r.who ?? "");
  expect(who.some((w) => w.startsWith(stoppedTurn === 0 ? "deva" : "devb"))).toBe(true);
  expect(who.some((w) => w.startsWith(stoppedTurn === 0 ? "devb" : "deva"))).toBe(false);
  // The other task goes on: its delegated Order stays open.
  const closing = (index: number) => d.daemon.closingEvent(delegated[index]!.threadId, delegated[index]!.orderId);
  await waitFor(() => closing(stoppedTurn) !== undefined);
  expect(closing(1 - stoppedTurn)).toBeUndefined();
  const exact = async (orderId: string) => {
    const response = await fetch(`http://${d.addr}/api/threads/${a.threadId}/result?orderId=${orderId}`);
    expect(response.status).toBe(200);
    return response.json();
  };
  expect(await exact(stopping)).toMatchObject({ status: "done", taskStop: { orderId: stopping, state: "unconfirmed" } });
  const independent = await exact(untouched);
  expect(independent).toMatchObject({ status: "done" });
  expect(independent).not.toHaveProperty("taskStop");
}, 30_000);
