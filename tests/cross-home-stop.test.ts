import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Methods } from "@cafe/protocol";
import type { OrderHandle } from "@cafe/protocol/client";
import { barista, FAST, identity, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";

/**
 * Cross-Home stop and withdrawal (spec 2026-12-18 rev.2): a person on the owner Home asks `dev`, a
 * member of another Home (worker); dev delegates to `helper` on its own Home.
 */
const cleanup = useCleanup();
const OWNER = "d".repeat(64);
type Pair = { threadId: string; orderId: string };
type Internals = { forwardFact(host: string, method: string, params: Record<string, unknown>): Promise<unknown>; forwards: { kick(): void } };

async function network(name: string, opts: { third?: boolean; devReplies?: boolean } = {}) {
  const temp = tempDir(cleanup, `cafe-${name}-`);
  const home = (host: string) => { const dir = join(temp, host); mkdirSync(dir); return dir; };
  const root = await startDaemon(`${name}-hub`, { mode: "root", home: home("root"), config: { security: { mode: "tls", tls: { port: 0 } } } });
  cleanup.push(root.stop);
  const timing = { ...FAST, unicastDeadlineMs: 30_000, linkConnectTimeoutMs: 2000 };
  const owner = await startEnrolledChild(root, `${name}-owner`, { home: home("owner"), timing });
  cleanup.push(owner.stop);
  const worker = await startEnrolledChild(root, `${name}-worker`, { home: home("worker"), timing });
  cleanup.push(worker.stop);
  const third = opts.third ? await startEnrolledChild(root, `${name}-third`, { home: home("third"), timing }) : undefined;
  if (third) cleanup.push(third.stop);
  const managed = { toolFeatures: ["order-start"] };
  const held: OrderHandle[] = [];
  const helper = await barista(worker.addr, identity("helper", managed), async (h) => { await h.ack(); held.push(h); if (opts.devReplies) await h.reply("helped"); else await new Promise(() => {}); });
  cleanup.push(() => helper.client.close());
  let task: OrderHandle | undefined;
  const dev = await barista(worker.addr, identity("dev", managed), async (h) => { await h.ack(); task = h; if (opts.devReplies) await h.reply("done"); else await new Promise(() => {}); });
  cleanup.push(() => dev.client.close());
  await waitFor(() => owner.daemon.rootOnline && worker.daemon.rootOnline && (!third || third.daemon.rootOnline) &&
    owner.daemon.registry.all().some((r) => r.address.startsWith("dev")));
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`http://${owner.addr}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": OWNER }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const created = await post("/api/orders", { body: "build the parser", to: "dev" });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const rootOrder = created.body as unknown as Pair;
  await waitFor(() => !!task);
  /** dev delegates to helper under the person's Order, on the worker Home. */
  const delegate = (body: string, extra: Record<string, unknown> = {}) =>
    dev.client.ask({ body, to: "helper", parentOrderId: rootOrder.orderId, parentThreadId: rootOrder.threadId, ...extra }) as Promise<Pair>;
  const stop = () => post(`/api/threads/${rootOrder.threadId}/orders/${rootOrder.orderId}/stop`, {});
  return { root, owner, worker, third, rootOrder, delegate, stop, held, post, dev };
}

it("a stop on the task's Home cancels work another Home created and refuses new work there", async () => {
  const { owner, worker, rootOrder, delegate, stop, dev } = await network("xstop");
  const child = await delegate("parse the headers");
  await waitFor(() => !!worker.daemon.metaOf(child.threadId));
  // The worker Home stamps its own child with the owner Home's task.
  expect(worker.daemon.metaOf(child.threadId)!.task).toEqual({ threadId: rootOrder.threadId, orderId: rootOrder.orderId, host: owner.daemon.host });
  // Spec one person §4.3/§4.6: on the worker Home its person may cancel the child (local work) but is
  // told to stop the task on the Home it began on; a stranger may do neither.
  const workerPerson = "e".repeat(64);
  writeFileSync(join(worker.home, "order-owner.key"), workerPerson, { mode: 0o600 });
  const childMeta = worker.daemon.metaOf(child.threadId)!;
  expect(worker.daemon.viewerOf(childMeta, workerPerson)).toEqual({ cancel: true, replace: false, stop: false, stopHost: owner.daemon.host });
  expect(worker.daemon.viewerOf(childMeta, "c".repeat(64))).toEqual({ cancel: false, replace: false, stop: false, stopHost: owner.daemon.host });

  const stopped = await stop();
  expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
  expect(stopped.body.state).not.toBe("stopped");
  await waitFor(() => worker.daemon.closingEvent(child.threadId, child.orderId)?.event.type === "order.closed", 10_000);
  expect(worker.daemon.closingEvent(child.threadId, child.orderId)?.event).toMatchObject({ status: "cancelled" });
  // The worker Home's own fence: a start request and an escalation under the task are refused there.
  expect(await dev.client.orderStart({ grantId: "g-after-stop", threadId: rootOrder.threadId, orderId: rootOrder.orderId })).toMatchObject({ granted: false });
  await expect(dev.client.ask({ body: "which format?", escalate: true, parentOrderId: rootOrder.orderId, parentThreadId: rootOrder.threadId }))
    .rejects.toMatchObject({ code: "task_stopped" });
  await waitFor(() => owner.daemon.taskStopOf(rootOrder.threadId, rootOrder.orderId)?.state === "stopped", 15_000);
  // Forwarding is finished and recorded, so a restart sends nothing again.
  await waitFor(() => Object.values(owner.daemon.store.taskStops()).some((r) => r.settled && r.confirmed?.includes(worker.daemon.host)));
}, 60_000);

it("reads not confirmed while the other Home cannot be reached, and delivers the stop on retry", async () => {
  const { owner, worker, rootOrder, delegate, stop } = await network("xretry");
  const child = await delegate("parse the headers");
  await waitFor(() => !!owner.daemon.metaOf(child.threadId));
  const internals = owner.daemon as unknown as Internals;
  const forward = internals.forwardFact.bind(owner.daemon);
  internals.forwardFact = async () => { throw new Error("no route"); };
  await stop();
  await new Promise((r) => setTimeout(r, 500));
  // Nothing reached the worker Home: its child is still open, and the owner says it cannot confirm.
  expect(worker.daemon.closingEvent(child.threadId, child.orderId)).toBeUndefined();
  const view = owner.daemon.taskStopOf(rootOrder.threadId, rootOrder.orderId)!;
  expect(view.reasons).toEqual(expect.arrayContaining([{ code: "elsewhere", host: worker.daemon.host }]));
  internals.forwardFact = forward;
  internals.forwards.kick();
  await waitFor(() => worker.daemon.closingEvent(child.threadId, child.orderId)?.event.type === "order.closed", 10_000);
  await waitFor(() => owner.daemon.taskStopOf(rootOrder.threadId, rootOrder.orderId)?.state === "stopped", 15_000);
}, 60_000);

it("a third Home cannot stop the owner's task on the worker Home", async () => {
  const { owner, worker, third, rootOrder, delegate, stop } = await network("xforge", { third: true });
  await delegate("parse the headers");
  const forge = (third!.daemon as unknown as Internals).forwardFact.bind(third!.daemon);
  const params = (host: string) => ({ task: { threadId: rootOrder.threadId, orderId: rootOrder.orderId, host }, requestedAt: Date.now(), operationId: "forged" });
  // Claiming to be the owner Home is refused: the Root stamps the real sender as the origin.
  await expect(forge(worker.daemon.host, Methods.taskStopForward, params(owner.daemon.host))).rejects.toMatchObject({ code: "not_task_owner" });
  // Its own claim on the same IDs is recorded under the third Home and matches nobody's work.
  await forge(worker.daemon.host, Methods.taskStopForward, params(third!.daemon.host));
  const next = await delegate("still allowed");
  await waitFor(() => !!worker.daemon.metaOf(next.threadId));
  expect(worker.daemon.closingEvent(next.threadId, next.orderId)).toBeUndefined();
  // The owner's real stop is not shadowed by the forged row.
  expect((await stop()).status).toBe(200);
  await waitFor(() => worker.daemon.closingEvent(next.threadId, next.orderId)?.event.type === "order.closed", 10_000);
}, 60_000);

it("after the owner deletes a finished Thread, the other Home refuses new linked work under it", async () => {
  const { owner, worker, rootOrder, delegate, post } = await network("xwithdraw", { devReplies: true });
  await waitFor(() => owner.daemon.closingEvent(rootOrder.threadId, rootOrder.orderId)?.event.type === "order.closed");
  // Positive pair: under a live (finished, not deleted) parent, cross-Home delegation works.
  const first = await delegate("first step");
  await waitFor(() => worker.daemon.closingEvent(first.threadId, first.orderId)?.event.type === "order.closed", 10_000);
  await waitFor(() => owner.daemon.closingEvent(first.threadId, first.orderId)?.event.type === "order.closed", 10_000);
  const removed = await fetch(`http://${owner.addr}/api/threads/${rootOrder.threadId}`, { method: "DELETE", headers: { "x-cafe-order-owner": OWNER } });
  expect(removed.status, await removed.clone().text()).toBe(200);
  const withdrawn = (worker.daemon as unknown as { withdrawn: Set<string> }).withdrawn;
  await waitFor(() => withdrawn.size > 0, 10_000);
  await expect(delegate("second step")).rejects.toMatchObject({ code: "unknown_parent" });
  void post;
}, 60_000);

it("a Home further down a delegation chain holds no copy of the parent, so it cannot link work under it", async () => {
  const { owner, third, rootOrder, delegate } = await network("xchain", { third: true, devReplies: true });
  const far = await barista(third!.addr, identity("far", { toolFeatures: ["order-start"] }), async (h) => { await h.ack(); await h.reply("checked"); });
  cleanup.push(() => far.client.close());
  await waitFor(() => owner.daemon.registry.all().some((r) => r.address.startsWith("far")));
  await waitFor(() => owner.daemon.closingEvent(rootOrder.threadId, rootOrder.orderId)?.event.type === "order.closed");
  const child = await delegate("check the edge cases", { to: "far" });
  await waitFor(() => !!third!.daemon.closingEvent(child.threadId, child.orderId), 10_000);
  // So a withdrawal need not reach it: the creator tells the Homes that hold copies (spec rev.2 residuals).
  await expect(far.client.ask({ body: "one more check", threadId: child.threadId, to: "helper" })).rejects.toMatchObject({ code: "unknown_parent" });
}, 60_000);
