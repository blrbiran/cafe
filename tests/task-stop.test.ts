import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { OrderHandle } from "@cafe/protocol/client";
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
  const stopped = await post(`/api/threads/${root.threadId}/orders/${root.orderId}/stop`, { operationId: "op-1" });
  expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
  await waitFor(() => d.daemon.closingEvent(delegation.threadId, delegation.orderId)?.event.type === "order.closed");
  expect(d.daemon.closingEvent(delegation.threadId, delegation.orderId)?.event).toMatchObject({ status: "cancelled" });
  expect(held[0]!.order.orderId).toBe(delegation.orderId);

  // The front door cannot start more work in the stopped task.
  await expect(front.client.ask({ body: "one more", to: "dev", parentOrderId: root.orderId, parentThreadId: root.threadId }))
    .rejects.toMatchObject({ code: "task_stopped" });
  // Repeating the stop returns the recorded one.
  const again = await post(`/api/threads/${root.threadId}/orders/${root.orderId}/stop`, { operationId: "op-2" });
  expect(again.body).toMatchObject({ threadId: root.threadId, orderId: root.orderId, requestedAt: stopped.body.requestedAt });
  // dev and front are managed only when their extension says so; these scripted clients are not.
  expect(again.body.state).toBe("unconfirmed");
  expect(again.body.reasons).toEqual(expect.arrayContaining([{ code: "outside", who: expect.stringMatching(/^dev/) }, { code: "outside", who: expect.stringMatching(/^front/) }]));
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
  try { expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 14 }); } finally { db.close(); }
  const again = await startDaemon("stop-restart", { home });
  cleanup.push(again.stop);
  expect(again.daemon.taskStopOf(delegation.threadId, delegation.orderId, undefined, true)).toMatchObject({ threadId: root.threadId, orderId: root.orderId });
}, 30_000);

it("joins an independent ask to the task only with delivery proof", async () => {
  const { d, root, delegation, dev } = await team("stop-provenance");
  const joined = await dev.client.ask({ body: "check the spec", to: "front", taskProvenance: delegation });
  expect(d.daemon.metaOf(joined.threadId)?.task).toEqual({ threadId: root.threadId, orderId: root.orderId, host: d.daemon.host });
  // A provenance-only parentOrderId (as MCP sends) never joins a task.
  const loose = await dev.client.ask({ body: "unrelated", to: "front", parentOrderId: delegation.orderId });
  expect(d.daemon.metaOf(loose.threadId)?.task).toBeUndefined();
  // The front door was never delivered dev's Order, so it cannot claim that task.
  const front2 = await barista(d.addr, identity("other"));
  cleanup.push(() => front2.client.close());
  const claimed = await front2.client.ask({ body: "sneak in", to: "dev", taskProvenance: delegation });
  expect(d.daemon.metaOf(claimed.threadId)?.task).toBeUndefined();
}, 30_000);
