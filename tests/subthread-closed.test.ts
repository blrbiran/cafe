import { afterEach, describe, expect, it, vi } from "vitest";
import { SUBTHREAD_REPLY_CHARS, subthreadReplyNote, type Order } from "@cafe/protocol";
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

  it.each([
    { scenario: "records a late child conclusion under its original parent Order", mismatchedParent: false },
    { scenario: "does not record a child conclusion when the resolved parent ID mismatches", mismatchedParent: true },
  ])("$scenario", async ({ mismatchedParent }) => {
    const d = await startDaemon("subthread-turn", { mode: "root" });
    cleanup.push(d.stop);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const dev = await barista(d.addr, identity("dev"), async (h) => {
      await h.ack();
      await held;
      await h.reply("late child answer");
    });
    cleanup.push(() => { dev.client.close(); release(); });
    let child: { threadId: string; orderId: string } | undefined;
    const lead = await barista(d.addr, identity("lead"), async (h) => {
      await h.ack();
      if (h.order.body === "first parent") {
        child = await lead.client.ask({ body: "linked work", to: "dev", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
      }
      await h.reply(h.order.body);
    });
    cleanup.push(() => lead.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const first = await c.ask({ body: "first parent", to: "lead" });
    await untilClosed(c, first.threadId, first.orderId);
    expect(child).toBeDefined();
    const second = await c.ask({ body: "second parent", to: "lead", threadId: first.threadId });
    await untilClosed(c, second.threadId, second.orderId);
    // Inject a lookup whose payload has the correct Thread and Host but a different Order ID,
    // as can happen when the selected envelope and its payload disagree in a legacy journal.
    const resolver = d.daemon as unknown as { findParentOrder(id: string, threadId?: string): Order | undefined };
    const resolveOrder = resolver.findParentOrder.bind(resolver);
    if (mismatchedParent) {
      const spy = vi.spyOn(resolver, "findParentOrder").mockImplementation((id, threadId) =>
        resolveOrder(id === first.orderId ? second.orderId : id, threadId));
      cleanup.push(() => { spy.mockRestore(); });
    }
    release();

    await waitFor(() => !!d.daemon.closingEvent(child!.threadId, child!.orderId));
    const read = d.daemon.thread(first.threadId)!;
    expect(read.events.filter(({ event }) => event.type === "subthread.closed")).toMatchObject(mismatchedParent ? [] : [{
      orderId: first.orderId,
      event: { childThreadId: child!.threadId, childOrderId: child!.orderId, lastReply: { text: "late child answer" } },
    }]);
    expect(read.meta).toMatchObject({ orderId: second.orderId, status: "done", replies: [{ text: "second parent" }] });
  });

  // #274: a 2000+ char child conclusion was clipped to 600 on the parent with no marker, so it read
  // as the whole conclusion. The event now says it is clipped and how long the whole result is.
  it("marks a clipped child conclusion and keeps the full length (#274)", async () => {
    const d = await startDaemon("subthread-clip", { mode: "root" });
    cleanup.push(d.stop);
    const long = `HEAD ${"x".repeat(2300)} TAIL`;
    let lead: Awaited<ReturnType<typeof barista>>;
    lead = await barista(d.addr, identity("lead"), async (h) => {
      await h.ack();
      await lead.client.ask({ body: "write it up", to: "dev", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
      await h.reply("delegated");
    });
    cleanup.push(() => lead.client.close());
    const dev = await barista(d.addr, identity("dev"), async (h) => {
      await h.ack();
      await h.reply(long);
    });
    cleanup.push(() => dev.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const parent = await c.ask({ body: "document the release", to: "lead" });
    await waitFor(() => d.daemon.thread(parent.threadId)!.events.some((e) => e.event.type === "subthread.closed"), 6000);
    const ev = d.daemon.thread(parent.threadId)!.events.find((e) => e.event.type === "subthread.closed")!.event as { childThreadId: string; lastReply?: { text: string; truncated?: true; length?: number } };
    expect(ev.lastReply).toMatchObject({ truncated: true, length: long.length });
    expect(ev.lastReply!.text).toHaveLength(SUBTHREAD_REPLY_CHARS);
    expect(subthreadReplyNote(ev.lastReply!, ev.childThreadId)).toBe(`… ${long.length - SUBTHREAD_REPLY_CHARS} more characters — full result: cafe thread ${ev.childThreadId}`);
    // The whole text is still in the child Thread.
    expect(d.daemon.thread(ev.childThreadId)!.events.some((e) => e.event.type === "order.replied" && (e.event as { text: string }).text === long)).toBe(true);
    // A short conclusion carries no marker, and an old 600-char event without one "may" be clipped.
    expect(subthreadReplyNote({ text: "brief" }, "C")).toBeUndefined();
    expect(subthreadReplyNote({ text: "y".repeat(SUBTHREAD_REPLY_CHARS) }, "C")).toMatch(/may be truncated/);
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