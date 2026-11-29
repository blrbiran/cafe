import { afterEach, describe, expect, it } from "vitest";
import { barista, customer, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";

// #194: the person's Thread only ever showed "delegated"; the child's real conclusion lived behind
// `cafe thread --children`. When the child closes, the parent Thread gets one system event with the
// child's last reply — a Thread event, never a reply, so it cannot be mistaken for the Barista's words.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("a child close is visible on its parent Thread (#194)", () => {
  it("appends exactly one subthread.closed with the child's last reply", async () => {
    const d = await startDaemon("subthread-close", { mode: "root" });
    cleanup.push(d.stop);
    let lead: Awaited<ReturnType<typeof barista>>;
    lead = await barista(d.addr, identity("lead"), async (h) => {
      await h.ack();
      await lead.client.ask({ body: "check parsing", to: "dev", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
      await h.reply("delegated");
    });
    cleanup.push(() => lead.client.close());
    const dev = await barista(d.addr, identity("dev"), async (h) => {
      await h.ack();
      await h.reply("CHILD-RESULT: the answer is 42");
    });
    cleanup.push(() => dev.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const parent = await c.ask({ body: "verify the release", to: "lead" });
    await waitFor(() => d.daemon.thread(parent.threadId)!.events.some((e) => e.event.type === "subthread.closed"), 6000);

    const events = d.daemon.thread(parent.threadId)!.events.filter((e) => e.event.type === "subthread.closed");
    expect(events).toHaveLength(1);
    const ev = events[0]!.event as { type: string; childThreadId: string; status: string; lastReply?: { text: string } };
    expect(ev.status).toBe("done");
    expect(ev.lastReply?.text).toContain("CHILD-RESULT: the answer is 42");
    // It is not a reply: the parent's own answers are unchanged.
    const parentReplies = d.daemon.thread(parent.threadId)!.meta.replies.map((r) => r.text);
    expect(parentReplies).toEqual(["delegated"]);

    // A second read/backfill must not duplicate it.
    await new Promise((r) => setTimeout(r, 100));
    expect(d.daemon.thread(parent.threadId)!.events.filter((e) => e.event.type === "subthread.closed")).toHaveLength(1);
  });

  // Review finding: a clarification (escalate) closes itself `done` the moment it is asked, so the
  // parent got a false "child finished" while it still awaited the person's answer.
  it("does not mark a clarification as a finished child when it is asked", async () => {
    const d = await startDaemon("subthread-clar", { mode: "root" });
    cleanup.push(d.stop);
    let member: Awaited<ReturnType<typeof barista>>;
    member = await barista(d.addr, identity("tester"), async (h) => {
      await h.ack();
      await member.client.ask({ body: "include old syntax?", escalate: true, parentOrderId: h.order.orderId, parentThreadId: h.order.threadId });
    });
    cleanup.push(() => member.client.close());
    const owner = "f".repeat(64);
    const parent = await d.daemon.createOrder({ body: "check parser", kind: "order", to: "tester" }, undefined, owner);
    await new Promise((r) => setTimeout(r, 800));
    expect(d.daemon.thread(parent.threadId)!.events.filter((e) => e.event.type === "subthread.closed")).toHaveLength(0);
  });
});