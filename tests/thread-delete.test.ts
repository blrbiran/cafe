import * as fs from "node:fs";
import type { OrderHandle } from "@cafe/protocol/client";
import { describe, expect, it, vi } from "vitest";
import { barista, customer, identity, startDaemon, untilClosed, useCleanup, waitFor } from "./helpers.js";

vi.mock("node:fs", { spy: true });

// #166: there was no way to delete one Thread by id, and a hand-edited DB left ghost search rows.
describe("delete a finished Thread by id (#166)", () => {
  it("deletes a finished Thread and refuses an open one", async () => {
    const d = await startDaemon("thread-del", { mode: "root" });
    try {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const slow = await barista(d.addr, identity("slow", { name: "slow" }), async (h) => { await h.ack(); await gate; await h.reply("done"); });
      const c = await customer(d.addr);
      const open = await c.ask({ body: "work", to: "slow#1@thread-del" });
      // An open Order cannot be deleted.
      expect(() => d.daemon.deleteThread(open.threadId)).toThrow(/open Order/i);
      release();
      await untilClosed(c, open.threadId, open.orderId);
      const res = d.daemon.deleteThread(open.threadId);
      expect(res.threadId).toBe(open.threadId);
      expect(d.daemon.thread(open.threadId)).toBeFalsy();
      c.close();
      slow.client.close();
    } finally {
      await d.stop();
    }
  });
});

const cleanup = useCleanup();
const ownerKey = "a".repeat(64);

async function linkedFixture() {
  const d = await startDaemon("linked-delete", { mode: "root" });
  cleanup.push(d.stop);
  const lead = await barista(d.addr, identity("lead"));
  cleanup.push(() => lead.client.close());
  const handles = new Map<string, OrderHandle>();
  const worker = await barista(d.addr, identity("worker"), async (h) => {
    await h.ack();
    handles.set(h.order.orderId, h);
  });
  cleanup.push(() => worker.client.close());
  const parent = await d.daemon.createOrder({ kind: "order", body: "parent", to: "lead" }, undefined, ownerKey);
  await waitFor(() => d.daemon.closingEvent(parent.threadId, parent.orderId)?.event.type === "order.closed");
  const linked = { parentThreadId: parent.threadId, parentOrderId: parent.orderId };
  const ask = (body: string) => d.daemon.createOrder({ kind: "order", body, to: "worker", ...linked }, undefined, ownerKey);
  const remove = () => d.daemon.deleteThread(parent.threadId);
  return { d, lead, parent, linked, handles, ask, remove };
}

it("refuses manual deletion while an exact descendant is still working", async () => {
  const { d, parent, ask, remove, handles } = await linkedFixture();
  const child = await ask("active child");
  await waitFor(() => handles.has(child.orderId));
  expect(remove).toThrow(expect.objectContaining({ code: "thread_has_dependents", message: expect.stringContaining(child.orderId) }));
  expect(d.daemon.store.manuallyDeletedOrder(parent.threadId, parent.orderId)).toBe(false);
  expect(d.daemon.store.threads.get(child.threadId)?.closedAt).toBeUndefined();
  await handles.get(child.orderId)!.reply("complete");
  await waitFor(() => d.daemon.closingEvent(child.threadId, child.orderId)?.event.type === "order.closed");
  expect(remove().threadId).toBe(parent.threadId);
});

it("finds a live grandchild linked to a previous child turn", async () => {
  const { d, parent, ask, remove, handles } = await linkedFixture();
  const child = await ask("child first turn");
  await waitFor(() => handles.has(child.orderId));
  await handles.get(child.orderId)!.reply("complete");
  await waitFor(() => d.daemon.closingEvent(child.threadId, child.orderId)?.event.type === "order.closed");
  const grandchild = await d.daemon.createOrder({ kind: "order", body: "still working", to: "worker", parentThreadId: child.threadId, parentOrderId: child.orderId }, undefined, ownerKey);
  await waitFor(() => handles.has(grandchild.orderId));
  const later = await d.daemon.createOrder({ kind: "order", body: "child second turn", to: "lead", threadId: child.threadId }, undefined, ownerKey);
  await waitFor(() => d.daemon.closingEvent(later.threadId, later.orderId)?.event.type === "order.closed");
  expect(remove).toThrow(expect.objectContaining({ code: "thread_has_dependents", message: expect.stringContaining(grandchild.orderId) }));
  expect(d.daemon.store.manuallyDeletedOrder(parent.threadId, parent.orderId)).toBe(false);
});

it("prunes unrelated history but keeps the exact old-turn path to live work", async () => {
  const { d, parent, ask, remove, handles } = await linkedFixture();
  const middle = await ask("middle on its first turn");
  await waitFor(() => handles.has(middle.orderId));
  await handles.get(middle.orderId)!.reply("middle finished");
  await waitFor(() => !!d.daemon.closingEvent(middle.threadId, middle.orderId));
  const leaf = await d.daemon.createOrder({ kind: "order", body: "still working", to: "worker", parentThreadId: middle.threadId, parentOrderId: middle.orderId }, undefined, ownerKey);
  await waitFor(() => handles.has(leaf.orderId));
  const complete = async (body: string, threadId?: string) => {
    const order = await d.daemon.createOrder({ kind: "order", body, to: "lead", threadId }, undefined, ownerKey);
    await waitFor(() => !!d.daemon.closingEvent(order.threadId, order.orderId));
    return order;
  };
  const later = await complete("middle on a later turn", middle.threadId);
  const unrelated = await complete("unrelated finished work");
  const past = (ids: string[]) => waitFor(() => ids.every((id) => Date.now() > (d.daemon.store.threads.get(id)?.lastActivityAt ?? Infinity)));
  await past([parent.threadId, middle.threadId, unrelated.threadId]);

  expect(d.daemon.prune(0, true).threads).toBe(1);
  expect(d.daemon.prune(0, false).threads).toBe(1);
  expect(d.daemon.store.threads.get(unrelated.threadId)).toBeUndefined();
  expect(d.daemon.store.threads.get(middle.threadId)?.orderId).toBe(later.orderId);
  expect(remove).toThrow(expect.objectContaining({ code: "thread_has_dependents", message: expect.stringContaining(leaf.orderId) }));
  expect(d.daemon.store.manuallyDeletedOrder(parent.threadId, parent.orderId)).toBe(false);
  await handles.get(leaf.orderId)!.reply("leaf finished");
  await waitFor(() => !!d.daemon.closingEvent(leaf.threadId, leaf.orderId));
  await past([leaf.threadId]);
  expect(d.daemon.prune(0, false).threads).toBe(3);
});

it("retains an unanswered clarification and its exact parent, then releases both", async () => {
  const { d, lead, parent } = await linkedFixture();
  const question = await lead.client.ask({ body: "what syntax?", escalate: true, parentThreadId: parent.threadId, parentOrderId: parent.orderId });
  await waitFor(() => !!d.daemon.closingEvent(question.threadId, question.orderId));
  expect(d.daemon.prune(0, false).threads).toBe(0);
  const accepted = await d.daemon.answerClarification(parent.threadId, question.threadId, { clarificationOrderId: question.orderId, text: "the default" }, ownerKey);
  await waitFor(() => !!d.daemon.closingEvent(accepted.threadId, accepted.orderId));
  await waitFor(() => Date.now() > (d.daemon.store.threads.get(question.threadId)?.lastActivityAt ?? Infinity));
  expect(d.daemon.prune(0, false).threads).toBe(2);
});

it("previews the same clarification protection as a sweep across an open write group", async () => {
  const { d, lead, parent } = await linkedFixture();
  const { store } = d.daemon;
  store.pendingQuestionIds(); // initialize the committed in-memory candidate set
  const at = Date.now() - 500;
  const threadId = "pending-fixture";
  const orderId = "publication-fixture";
  const order = { threadId, orderId, body: "question", kind: "order" as const, needsHuman: true as const,
    from: { id: lead.rec.agentId, address: lead.rec.address, host: d.daemon.host },
    parentThreadId: parent.threadId, parentOrderId: parent.orderId, turn: 1, createdAt: at, depth: 1, chain: [], history: [] };
  const file = store.threadFile(threadId, at);
  store.group(() => {
    store.appendEvent(file, { threadId, orderId, at, host: d.daemon.host, eventId: "publish-fixture", event: { type: "order.created", order } });
    store.appendEvent(file, { threadId, orderId, at, host: d.daemon.host, eventId: "close-fixture", event: { type: "order.closed", status: "done" } });
    store.putThread({ threadId, orderId, kind: "order", status: "done", from: order.from, parentThreadId: parent.threadId,
      parentOrderId: parent.orderId, createdAt: at, lastActivityAt: at, file, turns: 1, targets: [], summary: "question",
      summaryTurn: 1, replies: [], declines: [], clarification: { orderId, question: "question" } });
  });
  expect(store.inGroup).toBe(true);
  expect(d.daemon.prune(0, true).threads).toBe(0);
  expect(d.daemon.prune(0, false).threads).toBe(0);
  expect(store.threads.get(threadId)?.clarification?.orderId).toBe(orderId);
});

it("acknowledges a manual deletion only after its exact tombstone is visible", async () => {
  const { d, parent, remove } = await linkedFixture();
  let parentSeenByEarlierCommit = false;
  d.daemon.store.group(() => {
    d.daemon.store.setKv("fixture-group", true);
    d.daemon.store.afterCommit(() => { parentSeenByEarlierCommit = !!d.daemon.store.threads.get(parent.threadId); });
  });
  expect(d.daemon.store.inGroup).toBe(true);
  expect(remove().threadId).toBe(parent.threadId);
  expect(parentSeenByEarlierCommit).toBe(true);
  expect(d.daemon.store.manuallyDeletedOrder(parent.threadId, parent.orderId)).toBe(true);
  expect(d.daemon.store.inTransaction).toBe(false);
});

it("preserves the committed parent fence when the mirror size cannot be read", async () => {
  const { d, parent, ask, remove } = await linkedFixture();
  const file = d.daemon.store.threads.get(parent.threadId)!.file;
  await waitFor(() => fs.existsSync(file));
  const readStat = (await vi.importActual<typeof fs>("node:fs")).statSync;
  const fault = vi.mocked(fs.statSync).mockImplementation((path, options) => {
    if (path === file) throw Object.assign(new Error("fixture could not stat mirror"), { code: "EIO" });
    return readStat(path, options);
  });
  try {
    expect(remove()).toMatchObject({ threadId: parent.threadId });
  } finally {
    fault.mockRestore();
  }
  expect(d.daemon.store.manuallyDeletedOrder(parent.threadId, parent.orderId)).toBe(true);
  await expect(ask("late linked work")).rejects.toMatchObject({ code: "unknown_parent" });
});

it("does not let warm exact parent evidence admit a new linked Order", async () => {
  const { d, lead, parent, ask, remove } = await linkedFixture();
  // A real acknowledged parent is still cached in this incarnation after its journal is removed.
  remove();
  await expect(ask("late linked work")).rejects.toMatchObject({
    code: "unknown_parent", message: `cannot find parent order ${parent.orderId} in thread ${parent.threadId}`,
  });
  await expect(lead.client.ask({ body: "late question", parentOrderId: parent.orderId, escalate: true }))
    .rejects.toMatchObject({ code: "unknown_parent", message: `cannot find parent order ${parent.orderId}` });
  expect(d.daemon.store.threads.listByParent(parent.threadId, 10)).toEqual([]);
});

it("does not inherit a deleted parent into a linked follow-up", async () => {
  const { d, ask, remove, handles } = await linkedFixture();
  const child = await ask("first child");
  await waitFor(() => handles.has(child.orderId));
  await handles.get(child.orderId)!.reply("complete");
  await waitFor(() => d.daemon.closingEvent(child.threadId, child.orderId)?.event.type === "order.closed");
  remove();
  await expect(d.daemon.createOrder({ kind: "order", body: "late follow-up", threadId: child.threadId, to: "worker" }, undefined, ownerKey))
    .rejects.toMatchObject({ code: "unknown_parent" });
  expect(d.daemon.store.threads.get(child.threadId)).toMatchObject({ orderId: child.orderId, turns: 1 });
});

it.each([true, false])("orders the deletion and replacement commits (delete first: %s)", async (deleteFirst) => {
  const { d, parent, ask, remove, handles } = await linkedFixture();
  const child = await ask("before replacement");
  await waitFor(() => handles.has(child.orderId));

  // Gate only the asynchronous replacement preflight, then run the actual route and journal writes.
  const daemon = d.daemon as unknown as { route(order: unknown, prior: unknown, broadcast: boolean): Promise<unknown> };
  const route = daemon.route.bind(daemon);
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  const gate = vi.spyOn(daemon, "route").mockImplementation(async (...args) => {
    enter();
    await proceed;
    return route(...args);
  });
  const pending = d.daemon.createOrder({ kind: "order", body: "replacement", to: "worker", threadId: child.threadId, replaceOrderId: child.orderId }, undefined, ownerKey);
  try {
    await Promise.race([entered, pending.then(() => { throw new Error("replacement skipped its preflight"); })]);
    if (deleteFirst) {
      expect(remove).toThrow(expect.objectContaining({ code: "thread_has_dependents" }));
      // An old release could commit this tombstone while the preflight was suspended.
      d.daemon.store.deleteThreads([d.daemon.store.threads.get(parent.threadId)!], "manual");
    }
    release();
    if (deleteFirst) {
      await expect(pending).rejects.toMatchObject({ code: "unknown_parent" });
      expect(d.daemon.store.threads.get(child.threadId)).toMatchObject({ orderId: child.orderId, turns: 1 });
      const events = d.daemon.thread(child.threadId)!.events;
      expect(events.some(({ event }) => event.type === "order.replaced" || event.type === "order.cancelled")).toBe(false);
      await handles.get(child.orderId)!.reply("original finishes");
      await waitFor(() => d.daemon.closingEvent(child.threadId, child.orderId)?.event.type === "order.closed");
      expect(await d.daemon.orderResult(child.threadId, child.orderId)).toMatchObject({ status: "done" });
    } else {
      const replacement = await pending;
      expect(d.daemon.thread(child.threadId)?.events).toContainEqual(expect.objectContaining({ orderId: replacement.orderId, event: expect.objectContaining({ type: "order.replaced" }) }));
      expect(remove).toThrow(expect.objectContaining({ code: "thread_has_dependents", message: expect.stringContaining(replacement.orderId) }));
      expect(d.daemon.store.manuallyDeletedOrder(parent.threadId, parent.orderId)).toBe(false);
      expect(d.daemon.store.threads.get(child.threadId)).toMatchObject({ orderId: replacement.orderId, turns: 2 });
      expect(d.daemon.thread(child.threadId)?.events).toContainEqual(expect.objectContaining({ orderId: replacement.orderId, event: expect.objectContaining({ type: "order.replaced" }) }));
    }
  } finally {
    release();
    await pending.catch(() => {});
    gate.mockRestore();
  }
});