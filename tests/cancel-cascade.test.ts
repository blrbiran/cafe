import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { OrderHandle } from "@cafe/protocol/client";
import { barista, customer, identity, startDaemon, untilClosed, waitFor, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

const cancelledEvents = (daemon: { thread(id: string): { events: Array<{ event: { type: string; reason?: string } }> } | undefined }, threadId: string) =>
  (daemon.thread(threadId)?.events ?? []).filter(({ event }) => event.type === "order.cancelled");

describe("parent cancel cascade", () => {
  it("cancels the open linked child of the cancelled Order only", async () => {
    const d = await startDaemon("cancel-cascade", { mode: "root" });
    cleanup.push(d.stop);

    let releaseA!: () => void;
    const barrierA = new Promise<void>((resolve) => { releaseA = resolve; });
    let releaseB!: () => void;
    const barrierB = new Promise<void>((resolve) => { releaseB = resolve; });
    const children: Array<{ orderId: string; threadId: string }> = [];
    const dev = await barista(d.addr, identity("dev"), async (h) => {
      await h.ack();
      const body = h.order.body;
      if (body.includes("child A")) { await barrierA; await h.reply("A done"); return; }
      await barrierB;
      await h.reply("B done");
    });
    cleanup.push(() => dev.client.close());
    let leadClient: import("@cafe/protocol/client").CafeClient | undefined;
    let turn = 0;
    const lead = await barista(d.addr, identity("lead"), async (h) => {
      await h.ack();
      const firstTurn = turn++ === 0;
      children.push(await leadClient!.ask({ body: firstTurn ? "child A" : "child B", to: "dev", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId }));
      await h.reply("delegated", firstTurn);
    });
    cleanup.push(() => lead.client.close());
    leadClient = lead.client;
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const first = await c.ask({ body: "first task", to: "lead" });
    await untilClosed(c, first.threadId, first.orderId);
    await waitFor(() => children.length === 1);
    const followup = await c.ask({ body: "second task", threadId: first.threadId });
    await waitFor(() => children.length === 2);

    const result = await c.cancel(followup.threadId, followup.orderId);
    expect(result.cascaded).toEqual([{ threadId: children[1]!.threadId, orderId: children[1]!.orderId }]);
    await waitFor(() => d.daemon.thread(children[1]!.threadId)?.meta.status === "cancelled");
    expect(cancelledEvents(d.daemon, children[1]!.threadId)[0]?.event).toMatchObject({ reason: "parent_cancelled" });
    // Child A belongs to the previous turn and keeps running.
    expect(d.daemon.thread(children[0]!.threadId)?.meta.status).toBe("working");
    expect(cancelledEvents(d.daemon, children[0]!.threadId)).toEqual([]);

    // A second cancel reports the Order as stale and emits nothing.
    await expect(c.cancel(followup.threadId, followup.orderId)).rejects.toMatchObject({ code: "stale_order" });
    expect(cancelledEvents(d.daemon, children[1]!.threadId)).toHaveLength(1);

    releaseA();
    releaseB();
  }, 20_000);

  it("advises the exact authorized owner about retained older work without cancelling it", async () => {
    const d = await startDaemon("cancel-advice", { mode: "root" });
    cleanup.push(d.stop);
    const lead = await barista(d.addr, identity("lead"));
    cleanup.push(() => lead.client.close());
    const worker = await barista(d.addr, identity("worker"), async (h) => { await h.ack(); });
    cleanup.push(() => worker.client.close());
    const a = "a".repeat(64), b = "b".repeat(64);
    const make = (to: string, ownerKey = a, fields: { threadId?: string; parentThreadId?: string; parentOrderId?: string } = {}) =>
      d.daemon.createOrder({ kind: "order", body: "a task", to, ...fields }, undefined, ownerKey);
    const pair = (order: { threadId: string; orderId: string }) => ({ parentThreadId: order.threadId, parentOrderId: order.orderId });
    const closed = (order: { threadId: string; orderId: string }) => waitFor(() => !!d.daemon.closingEvent(order.threadId, order.orderId));
    const working = (order: { threadId: string }) => waitFor(() => d.daemon.thread(order.threadId)?.meta.status === "working");
    const cancel = async ({ threadId, orderId }: { threadId: string; orderId: string }, key: string) => {
      const response = await fetch(`http://${d.addr}/api/threads/${threadId}/orders/${orderId}/cancel`, { method: "POST", headers: { "x-cafe-order-owner": key } });
      return { status: response.status, body: await response.json() };
    };

    const root = await make("lead");
    await closed(root);
    const middle = await make("lead", a, pair(root));
    await closed(middle);
    const tip = await make("worker", a, pair(middle));
    await working(tip);
    await closed(await make("lead", a, { threadId: middle.threadId }));
    const evidence = { threadId: tip.threadId, orderId: tip.orderId, host: "cancel-advice" };
    const staleOrder = { status: 400, body: { error: "stale_order", linkedWork: { active: [evidence] } } };
    expect(await cancel(root, a)).toMatchObject(staleOrder);
    const otherTurn = await make("lead", b, { threadId: root.threadId });
    await closed(otherTurn);
    const otherTip = await make("worker", b, pair(otherTurn));
    const current = await make("worker", a, { threadId: root.threadId });
    await working(otherTip);
    await working(current);

    const stale = await cancel(root, a);
    expect(stale).toMatchObject(staleOrder);
    expect(stale.body).not.toHaveProperty("cascaded");
    expect((await cancel(root, b)).body).not.toHaveProperty("linkedWork");
    expect((await cancel({ threadId: middle.threadId, orderId: root.orderId }, a)).body).not.toHaveProperty("linkedWork");
    expect(cancelledEvents(d.daemon, tip.threadId)).toEqual([]);
    expect(cancelledEvents(d.daemon, otherTip.threadId)).toEqual([]);

    const result = await cancel(current, a);
    expect(result).toMatchObject({ status: 200, body: { linkedWork: { active: [evidence] } } });
    expect(d.daemon.thread(tip.threadId)?.meta.status).toBe("working");
    expect(d.daemon.thread(otherTip.threadId)?.meta.status).toBe("working");
  }, 15_000);

  it("names the accepting Host for a remotely created child without granting its cancellation", async () => {
    const root = await startDaemon("cancel-origin", { mode: "root" });
    cleanup.push(root.stop);
    const remote = await startDaemon("cancel-peer", { config: { root: root.addr } });
    cleanup.push(remote.stop);
    const lead = await barista(remote.addr, identity("lead"));
    cleanup.push(() => lead.client.close());
    const worker = await barista(remote.addr, identity("worker"), async (h) => { await h.ack(); });
    cleanup.push(() => worker.client.close());
    await waitFor(() => !!root.daemon.registry.get(lead.rec.agentId));
    const ownerKey = "a".repeat(64);
    const parent = await root.daemon.createOrder({ kind: "order", body: "parent", to: lead.rec.address }, undefined, ownerKey);
    await waitFor(() => !!root.daemon.closingEvent(parent.threadId, parent.orderId));
    const child = await lead.client.ask({ body: "continue", to: worker.rec.address, parentThreadId: parent.threadId, parentOrderId: parent.orderId });
    await waitFor(() => root.daemon.thread(child.threadId)?.meta.status === "working");
    const send = (addr: string, threadId: string, orderId: string, headers: Record<string, string>) =>
      fetch(`http://${addr}/api/threads/${threadId}/orders/${orderId}/cancel`, { method: "POST", headers });
    const advice = await send(root.addr, parent.threadId, parent.orderId, { "x-cafe-order-owner": ownerKey });
    expect(await advice.json()).toMatchObject({ error: "stale_order", linkedWork: { active: [{ threadId: child.threadId, orderId: child.orderId, host: "cancel-peer" }] } });
    expect((await send(remote.addr, child.threadId, child.orderId, { "x-cafe-order-owner": ownerKey })).status).toBe(400);
    expect(remote.daemon.thread(child.threadId)?.meta.status).toBe("working");
    const operator = readFileSync(join(remote.home, "operator.key"), "utf8").trim();
    expect((await send(remote.addr, child.threadId, child.orderId, { "x-cafe-operator-key": operator })).status).toBe(200);
    expect(remote.daemon.thread(child.threadId)?.meta.status).toBe("cancelled");
  }, 15_000);

  it("limits advice even when more open child Orders are visible", async () => {
    const d = await startDaemon("cancel-many", { mode: "root" });
    cleanup.push(d.stop);
    const lead = await barista(d.addr, identity("lead"));
    cleanup.push(() => lead.client.close());
    const worker = await barista(d.addr, identity("worker"), async (h) => { await h.ack(); });
    cleanup.push(() => worker.client.close());
    const ownerKey = "a".repeat(64);
    const parent = await d.daemon.createOrder({ kind: "order", body: "parent", to: "lead" }, undefined, ownerKey);
    await waitFor(() => !!d.daemon.closingEvent(parent.threadId, parent.orderId));
    const ids = new Set<string>();
    for (let i = 0; i < 13; i++) {
      const child = await d.daemon.createOrder({ kind: "order", body: `child ${i}`, to: "worker", parentThreadId: parent.threadId, parentOrderId: parent.orderId }, undefined, ownerKey);
      ids.add(child.orderId);
    }
    const response = await fetch(`http://${d.addr}/api/threads/${parent.threadId}/orders/${parent.orderId}/cancel`, { method: "POST", headers: { "x-cafe-order-owner": ownerKey } });
    expect(response.status).toBe(400);
    const result = await response.json() as { linkedWork?: { active: Array<{ orderId: string }>; limited: boolean } };
    expect(result.linkedWork?.limited).toBe(true);
    expect(result.linkedWork?.active).toHaveLength(12);
    expect(new Set(result.linkedWork?.active.map(({ orderId }) => orderId)).size).toBe(12);
    expect(result.linkedWork?.active.every(({ orderId }) => ids.has(orderId))).toBe(true);
  });

  it("reports incomplete advice with no observations when closed siblings use up the budget", async () => {
    const d = await startDaemon("cancel-wide", { mode: "root" });
    cleanup.push(d.stop);
    const lead = await barista(d.addr, identity("lead"));
    cleanup.push(() => lead.client.close());
    const worker = await barista(d.addr, identity("worker"), async (h) => { await h.ack(); });
    cleanup.push(() => worker.client.close());
    const key = "a".repeat(64);
    const ask = (to: string, link = {}) => d.daemon.createOrder({ kind: "order", body: "work", to, ...link }, undefined, key);
    const parent = await ask("lead");
    await waitFor(() => !!d.daemon.closingEvent(parent.threadId, parent.orderId));
    const link = { parentThreadId: parent.threadId, parentOrderId: parent.orderId };
    const older = await ask("worker", link);
    for (let index = 0; index < 32; index++) {
      const child = await ask("lead", link);
      await waitFor(() => !!d.daemon.closingEvent(child.threadId, child.orderId));
    }
    const cancel = async (orderId: string, owner: string) => {
      const response = await fetch(`http://${d.addr}/api/threads/${parent.threadId}/orders/${orderId}/cancel`, { method: "POST", headers: { "x-cafe-order-owner": owner } });
      return { status: response.status, body: await response.json() };
    };
    const limited = { linkedWork: { active: [], limited: true } };
    expect(await cancel(parent.orderId, key)).toMatchObject({ status: 400, body: { error: "stale_order", ...limited } });
    expect((await cancel(parent.orderId, "b".repeat(64))).body).not.toHaveProperty("linkedWork");
    const followUp = await ask("worker", { threadId: parent.threadId });
    expect(await cancel(followUp.orderId, key)).toMatchObject({ status: 200, body: limited });
    expect(d.daemon.thread(older.threadId)?.meta.status).toBe("working");
  }, 15_000);

  it("refuses new linked work after the parent Order is cancelled", async () => {
    const d = await startDaemon("cancel-no-new-child", { mode: "root" });
    cleanup.push(d.stop);
    let parent: OrderHandle | undefined;
    const lead = await barista(d.addr, identity("lead"), async (h) => {
      await h.ack();
      parent = h;
      await h.reply("working", false);
    });
    cleanup.push(() => lead.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const order = await c.ask({ body: "a task", to: "lead" });
    await waitFor(() => parent !== undefined);
    await c.cancel(order.threadId, order.orderId);
    await expect(lead.client.ask({
      body: "late child", to: "lead", parentThreadId: order.threadId, parentOrderId: order.orderId,
    })).rejects.toMatchObject({ code: "conflict" });
  }, 15_000);
});
