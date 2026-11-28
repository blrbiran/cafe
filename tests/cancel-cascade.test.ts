import { afterEach, describe, expect, it } from "vitest";
import type { OrderHandle } from "@cafe/protocol/client";
import { barista, customer, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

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
