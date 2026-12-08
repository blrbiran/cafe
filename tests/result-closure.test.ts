import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CafeClient } from "@cafe/protocol/client";
import type { ThreadMeta } from "@cafe/protocol";
import { projectTaskStatus } from "@cafe/protocol";
import { barista, identity, startDaemon, waitFor } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const detail = async (addr: string, threadId: string) => (await (await fetch(`http://${addr}/api/threads/${threadId}`)).json() as { meta: ThreadMeta }).meta;

it("returns the registered asker's historical failure and replacement status on exact reads", async () => {
  const d = await startDaemon("exact-result", { mode: "root" });
  cleanup.push(d.stop);
  const asker = new CafeClient({ daemon: d.addr });
  cleanup.push(() => asker.close());
  await asker.connect(identity("asker"));
  const worker = await barista(d.addr, identity("worker"), async (h) => {
    await h.ack();
    if (h.order.body === "fail") await h.decline("did not start", { unavailable: true, started: false });
    else if (h.order.body !== "held") await h.reply(h.order.body);
  });
  cleanup.push(() => worker.client.close());

  const failed = await asker.ask({ body: "fail", to: "worker" });
  await waitFor(() => d.daemon.closingEvent(failed.threadId, failed.orderId)?.event.type === "order.closed");
  const held = await asker.ask({ body: "held", to: "worker", threadId: failed.threadId });
  const replacement = await asker.ask({ body: "replacement answer", to: "worker", threadId: held.threadId, replaceOrderId: held.orderId });
  await waitFor(() => d.daemon.closingEvent(replacement.threadId, replacement.orderId)?.event.type === "order.closed");

  await expect(asker.orderResult(failed.threadId, failed.orderId)).resolves.toMatchObject({
    status: "failed", replies: [], declines: [{ reason: "did not start", started: false }],
  });
  await expect(asker.orderResult(held.threadId, held.orderId)).resolves.toMatchObject({ status: "cancelled", replies: [] });
  await expect(asker.orderResult(replacement.threadId, replacement.orderId)).resolves.toMatchObject({
    status: "done", replies: [{ text: "replacement answer" }],
  });
  await expect(worker.client.orderResult(failed.threadId, failed.orderId)).rejects.toThrow("no matching Order this agent asked");
});

it("refuses an exact Agent result whose creation is missing from its journal", async () => {
  const d = await startDaemon("exact-missing", { mode: "root" });
  cleanup.push(d.stop);
  const asker = new CafeClient({ daemon: d.addr });
  cleanup.push(() => asker.close());
  await asker.connect(identity("asker"));
  const worker = await barista(d.addr, identity("worker"));
  cleanup.push(() => worker.client.close());
  const order = await asker.ask({ body: "recorded answer", to: "worker" });
  await waitFor(() => d.daemon.closingEvent(order.threadId, order.orderId)?.event.type === "order.closed");
  await expect(asker.orderResult(order.threadId, order.orderId)).resolves.toMatchObject({ status: "done" });

  const read = d.daemon.store.readOrderEvents.bind(d.daemon.store);
  const missing = vi.spyOn(d.daemon.store, "readOrderEvents").mockImplementation((file, orderId) =>
    orderId === order.orderId ? [] : read(file, orderId));
  try {
    await expect(asker.orderResult(order.threadId, order.orderId)).rejects.toThrow("no matching Order this agent asked");
  } finally {
    missing.mockRestore();
  }
});

// Round 82: the result window stops at the Order's last creation. A final that sits before a
// repeated creation is therefore not in `replies`, but the Order's metadata keeps the timestamp and
// it still decides `taskStatus` — the two facts must not be conflated.
it("keeps a pre-creation final as metadata evidence, not as a reply", async () => {
  const d = await startDaemon("exact-prior-final", { mode: "root" });
  cleanup.push(d.stop);
  const asker = new CafeClient({ daemon: d.addr });
  cleanup.push(() => asker.close());
  await asker.connect(identity("asker"));
  const worker = await barista(d.addr, identity("worker"), async (h) => { await h.ack(); await h.reply("the answer"); });
  cleanup.push(() => worker.client.close());

  const order = await asker.ask({ body: "recorded question", to: "worker" });
  await waitFor(() => d.daemon.closingEvent(order.threadId, order.orderId)?.event.type === "order.closed");
  const meta = d.daemon.store.threads.get(order.threadId)!;
  const file = meta.file;
  const priorFinal = d.daemon.store.readOrderEvents(file, order.orderId).find(({ event }) => event.type === "order.replied" && event.final)!;
  // Move the Order's only creation behind its final, so the window starts after the reply.
  const created = d.daemon.store.readOrderEvents(file, order.orderId).find(({ event }) => event.type === "order.created")!;
  // Round 86: a copy carrying the same position would claim a slot already taken. This fixture is a
  // second, distinct row, so the Store must assign it a fresh position — strip the inherited pair.
  const { originHost: _h, originSeq: _s, ...freshCreation } = created;
  d.daemon.store.appendEvent(file, { ...freshCreation, eventId: `${created.eventId}-repeated`, at: priorFinal.at + 1 });
  // `appendEvent` is synchronous; re-read to prove the repeated creation is now what the window starts at.
  expect(d.daemon.store.readOrderEvents(file, order.orderId)[0]?.eventId).toBe(`${created.eventId}-repeated`);
  // The adapter prefers its live meta, so the timestamp evidence must be set there too.
  const live = { ...meta, finalReplyAt: priorFinal.at };
  d.daemon.store.putThread(live);
  (d.daemon as unknown as { metas: Map<string, ThreadMeta> }).metas.set(live.threadId, live);
  // A linked agent-origin child closes before that final timestamp: the whole-task status can only
  // be `done` if the metadata fallback really reaches `taskStatus` (without it: awaiting_report).
  const child = {
    ...live, threadId: `${live.threadId}-child`, orderId: `${live.orderId}-child`,
    parentThreadId: live.threadId, parentOrderId: live.orderId,
    status: "done" as const, origin: "agent" as const, closedAt: priorFinal.at - 1,
    summary: "child", replies: [], declines: [],
  };
  d.daemon.store.putThread(child);

  // The Agent RPC drops `finalReplyAt`; the HTTP result view is the one that shows it.
  const response = await fetch(`http://${d.addr}/api/threads/${order.threadId}/result?orderId=${order.orderId}`);
  expect(response.status).toBe(200);
  const result = (await response.json()) as { replies: unknown[]; finalReplyAt?: number; taskStatus?: string };
  expect(result.replies).toEqual([]);
  expect(result.finalReplyAt).toBe(priorFinal.at);
  expect(result.taskStatus).toBe("done");
  expect(projectTaskStatus(live, [child])).toBe("done");
});

// Round 82: one exact historical read used to run two independent reverse scans for its markers.
// Count the work, not the clock: the merged store call replaces both findLastEvent predicates.
it("resolves an exact historical Order with one merged marker read", async () => {
  const d = await startDaemon("exact-markers", { mode: "root" });
  cleanup.push(d.stop);
  const asker = new CafeClient({ daemon: d.addr });
  cleanup.push(() => asker.close());
  await asker.connect(identity("asker"));
  const worker = await barista(d.addr, identity("worker"), async (h) => { await h.ack(); await h.reply("first answer"); });
  cleanup.push(() => worker.client.close());
  const first = await asker.ask({ body: "first", to: "worker" });
  await waitFor(() => d.daemon.closingEvent(first.threadId, first.orderId)?.event.type === "order.closed");
  const second = await asker.ask({ body: "second", to: "worker", threadId: first.threadId });
  await waitFor(() => d.daemon.closingEvent(second.threadId, second.orderId)?.event.type === "order.closed");

  const daemon = d.daemon as unknown as { taskOrderMeta: (t: string, o: string) => ThreadMeta | undefined };
  const lastEvent = vi.spyOn(d.daemon.store, "findLastEvent");
  const markers = vi.spyOn(d.daemon.store, "readOrderResultMarkers");
  try {
    expect(daemon.taskOrderMeta(second.threadId, first.orderId)).toMatchObject({ orderId: first.orderId, status: "done", reportedOrderId: undefined });
    expect(markers).toHaveBeenCalledTimes(1);
    // The merged read replaces both former findLastEvent predicates at this call site.
    expect(lastEvent).not.toHaveBeenCalled();
  } finally {
    lastEvent.mockRestore();
    markers.mockRestore();
  }
});

/** #197/#236: a human front door that delegated agent work and only wrote a final reply has no way to
 * close its taskStatus; the human-owner report is that exit, and pendingChildren is real. */
describe("result closure for a human front door (#197/#236)", () => {
  it("goes awaiting_report -> done via the owner report and reports a real pendingChildren", async () => {
    const d = await startDaemon("closure", { mode: "root" });
    cleanup.push(d.stop);
    const key = randomBytes(32).toString("hex");
    let releaseDev!: () => void;
    const barrier = new Promise<void>((resolve) => { releaseDev = resolve; });
    let leadClient: CafeClient | undefined;

    const dev = await barista(d.addr, identity("dev"), async (h) => { await h.ack(); await barrier; await h.reply("dev done"); });
    cleanup.push(() => dev.client.close());
    const lead = await barista(d.addr, identity("lead"), async (h) => {
      await h.ack();
      await leadClient!.ask({ body: "do the work", to: "dev", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
      await h.reply("delegated; will report");
    });
    cleanup.push(() => lead.client.close());
    leadClient = lead.client;

    // A person asks from the CLI (HTTP with an owner capability), addressed to the front door.
    const created = await (await fetch(`http://${d.addr}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": key },
      body: JSON.stringify({ body: "ship it", to: "lead", as: "cli@closure" }),
    })).json() as { threadId: string; orderId: string };

    await waitFor(async () => (await detail(d.addr, created.threadId)).pendingChildren === 1, 8000);
    expect((await detail(d.addr, created.threadId)).taskStatus).toBe("working");
    releaseDev();
    await waitFor(async () => (await detail(d.addr, created.threadId)).taskStatus === "awaiting_report", 8000);
    expect((await detail(d.addr, created.threadId)).pendingChildren).toBe(0);

    // A wrong key is rejected clearly.
    const denied = await fetch(`http://${d.addr}/api/threads/${created.threadId}/orders/${created.orderId}/report`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": randomBytes(32).toString("hex") },
      body: JSON.stringify({ text: "x" }),
    });
    expect(((await denied.json()) as { error?: string }).error).toMatch(/not_owner/);

    // The owner reports the result: taskStatus becomes done.
    const ok = await fetch(`http://${d.addr}/api/threads/${created.threadId}/orders/${created.orderId}/report`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": key },
      body: JSON.stringify({ text: "final result: done and reviewed" }),
    });
    expect((await ok.json()) as { reported?: boolean }).toMatchObject({ reported: true });
    expect((await detail(d.addr, created.threadId)).taskStatus).toBe("done");
    await expect(d.daemon.orderResult(created.threadId, created.orderId)).resolves.toMatchObject({
      taskStatus: "done",
      replies: [{ agentId: lead.rec.agentId, address: lead.rec.address, text: "delegated; will report" }],
      reports: [{ text: "final result: done and reviewed" }],
    });
  }, 25_000);
});