import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { orderReplyView } from "@cafe/protocol";
import { FAST, barista, customer, identity, startDaemon, untilClosed, waitFor, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

describe("fan-out wait policy (#39)", () => {
  it("closes after the first final answer and marks a target that never acknowledged skipped", async () => {
    const d = await startDaemon("pc1", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const fast = await barista(d.addr, identity("fast"), async (h) => {
      await h.ack();
      await h.reply("quick");
    });
    cleanup.push(() => fast.client.close());
    // Never acknowledges (its ack lease is far longer than the grace window).
    const silent = await barista(d.addr, identity("silent"), async () => {
      await new Promise((r) => setTimeout(r, 5000));
    });
    cleanup.push(() => silent.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const res = await c.ask({ body: "anything", broadcast: true });
    expect(res.decision).toMatchObject({ mode: "broadcast" });
    expect(res.decision.targets).toHaveLength(2);
    const events = await untilClosed(c, res.threadId, res.orderId);
    // Old behavior waited for the 800 ms broadcast deadline; the grace window closes it right after
    // the first answer. #265: asserted by cause (the skip says "answered first", not "deadline"),
    // not by wall-clock time, which a busy machine stretches.
    expect(events.find((e) => e.event.type === "order.closed")?.event).toMatchObject({ status: "done" });
    const skipped = events.filter((e) => e.event.type === "order.declined" && e.event.unavailable);
    expect(skipped.map((e) => (e.event as { agentId: string }).agentId)).toContain(silent.rec.agentId);
    expect(skipped.map((e) => (e.event as { reason?: string }).reason)).toEqual(["skipped: another Barista answered first"]);
  });

  it.each([
    { mode: "omitted", body: {}, collect: undefined, answers: ["quick"] },
    { mode: "any", body: { collect: "any" }, collect: "any", answers: ["quick"] },
    { mode: "all", body: { collect: "all" }, collect: "all", answers: ["quick", "slow"] },
  ])("collects by the request's collect ($mode); an acknowledged member is never marked skipped (#332)", async ({ body, collect, answers }) => {
    const graceMs = 60;
    const d = await startDaemon("collect-ingress", { mode: "root", timing: { ...FAST, graceMs } });
    cleanup.push(d.stop);
    let acknowledgeSlow!: () => void;
    let releaseSlow!: () => void;
    const slowAck = new Promise<void>((resolve) => { acknowledgeSlow = resolve; });
    const held = new Promise<void>((resolve) => { releaseSlow = resolve; });
    const fast = await barista(d.addr, identity("fast"), async (h) => {
      await h.ack();
      await slowAck;
      await h.reply("quick");
    });
    cleanup.push(() => fast.client.close());
    const slow = await barista(d.addr, identity("slow"), async (h) => {
      await h.ack();
      acknowledgeSlow();
      await held;
      if (collect === "all") await h.reply("slow");
    });
    cleanup.push(() => slow.client.close());
    cleanup.push(() => {
      acknowledgeSlow();
      releaseSlow();
    });
    const res = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": "e".repeat(64) },
      body: JSON.stringify({ body: "collect test", broadcast: true, ...body }),
    });
    expect(res.status).toBe(200);
    const { threadId, orderId } = await res.json() as { threadId: string; orderId: string };
    const file = d.daemon.thread(threadId)!.meta.file;
    const readEvents = () => d.daemon.store.readOrderEvents(file, orderId);
    const created = readEvents().find(({ event }) => event.type === "order.created")?.event;
    if (created?.type !== "order.created") throw new Error("missing Order creation");
    expect(Object.hasOwn(created.order, "collect")).toBe(collect !== undefined);
    expect(created.order.collect).toBe(collect);

    if (collect === "all") {
      await waitFor(() => readEvents().some(({ event }) => orderReplyView(event)?.text === "quick"));
      await delay(3 * graceMs);
      expect(readEvents().some(({ event }) => event.type === "order.closed")).toBe(false);
      releaseSlow();
    }
    await waitFor(() => !!d.daemon.closingEvent(threadId, orderId));
    const events = readEvents();
    const closeAt = events.findIndex(({ event }) => event.type === "order.closed");
    expect(events[closeAt]?.event).toEqual(expect.objectContaining({ type: "order.closed", status: "done" }));
    const beforeClose = events.slice(0, closeAt);
    expect(beforeClose.flatMap(({ event }) => {
      const reply = orderReplyView(event);
      return reply?.final ? [reply.text] : [];
    })).toEqual(answers);
    // #332 (Round 170): the slow member acknowledged and is working; grace releases it silently.
    expect(events.some(({ event }) => event.type === "order.declined")).toBe(false);
  });

  it("releases an acknowledged member at grace and shows its late answer as its answer (#332)", async () => {
    const d = await startDaemon("pc1", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const fast = await barista(d.addr, identity("fast"), async (h) => {
      await h.ack();
      await h.reply("quick");
    });
    cleanup.push(() => fast.client.close());
    const slow = await barista(d.addr, identity("slow"), async (h) => {
      await h.ack();
      await new Promise((r) => setTimeout(r, 250));
      await h.reply("late but done");
    });
    cleanup.push(() => slow.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const res = await c.ask({ body: "anything", broadcast: true });
    const events = await untilClosed(c, res.threadId, res.orderId);
    // Nothing calls the working member skipped (Round 170: it acknowledged; grace only ends the wait).
    expect(events.some((e) => e.event.type === "order.declined")).toBe(false);
    expect(d.daemon.thread(res.threadId)!.meta.targetStates).toContainEqual(expect.objectContaining({ agentId: slow.rec.agentId, state: "unanswered" }));

    // The late reply lands, marked late, and the member's state becomes replied.
    await waitFor(() => (d.daemon.thread(res.threadId)?.meta.replies ?? []).some((r) => r.agentId === slow.rec.agentId), 5000);
    const meta = d.daemon.thread(res.threadId)!.meta;
    expect(meta.replies.find((r) => r.agentId === slow.rec.agentId)).toMatchObject({ text: "late but done", late: true });
    expect(meta.targetStates).toContainEqual(expect.objectContaining({ agentId: slow.rec.agentId, state: "replied" }));
    expect(meta.declines ?? []).not.toContainEqual(expect.objectContaining({ agentId: slow.rec.agentId }));
    expect(d.daemon.hints.current()[`slow@pc1`]?.declined ?? 0).toBe(0);
  });
});