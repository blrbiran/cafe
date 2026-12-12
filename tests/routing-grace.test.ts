import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { orderReplyView } from "@cafe/protocol";
import { keepAlive } from "@cafe/protocol/client";
import { FAST, barista, customer, identity, startDaemon, untilClosed, waitFor, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

describe("fan-out wait policy (#39)", () => {
  it("closes after the first final answer and marks silent targets skipped", async () => {
    const d = await startDaemon("pc1", { mode: "root", timing: { ...FAST, graceMs: 60 } });
    cleanup.push(d.stop);
    const fast = await barista(d.addr, identity("fast"), async (h) => {
      await h.ack();
      await h.reply("quick");
    });
    cleanup.push(() => fast.client.close());
    const silent = await barista(d.addr, identity("silent"), async (h) => {
      await h.ack();
      const stop = keepAlive(h, 50);
      await new Promise((r) => setTimeout(r, 5000));
      stop();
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
    { mode: "omitted", flags: [], collect: undefined, answers: ["quick"] },
    { mode: "any", flags: ["--collect", "any"], collect: "any", answers: ["quick"] },
    { mode: "all", flags: ["--collect", "all"], collect: "all", answers: ["quick", "slow"] },
  ])("preserves CLI collect intent ($mode) with legacy settlement", async ({ flags, collect, answers }) => {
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
    const { stdout } = await promisify(execFile)(process.execPath, [
      resolve(import.meta.dirname, "../packages/cli/bin/cafe.js"),
      "--json", "ask", "--async", "--broadcast", ...flags, "collect test",
    ], { env: { ...process.env, CAFE_HOME: d.home, CAFE_DAEMON: d.addr, CAFE_TOKEN: "t0k" } });
    const { threadId, orderId } = JSON.parse(stdout) as { threadId: string; orderId: string };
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
    expect(beforeClose.flatMap(({ event }) => event.type === "order.declined" && event.skipped ? [event.reason] : [])).toEqual(
      collect === "all" ? [] : ["skipped: another Barista answered first"],
    );
  });

  // #101: the skip is audit-worthy, but booking it as a *decline* made `cafe stats` say the slow
  // Barista refused work it actually did, and put the same agent in `meta.declines` and `meta.replies`.
  it("keeps a grace skip out of the decline books when the answer arrives anyway", async () => {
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
    // The skip is still on the wire, for audit.
    const skipped = events.filter((e) => e.event.type === "order.declined");
    expect(skipped.map((e) => (e.event as { agentId: string }).agentId)).toContain(slow.rec.agentId);

    // The late reply lands, and the books no longer contradict themselves.
    await waitFor(() => (d.daemon.thread(res.threadId)?.meta.replies ?? []).some((r) => r.agentId === slow.rec.agentId), 5000);
    const meta = d.daemon.thread(res.threadId)!.meta;
    expect(meta.declines ?? []).not.toContainEqual(expect.objectContaining({ agentId: slow.rec.agentId }));
    expect(d.daemon.hints.current()[`slow@pc1`]?.declined ?? 0).toBe(0);
  });
});