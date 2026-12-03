import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CafeClient } from "@cafe/protocol/client";
import type { ThreadMeta } from "@cafe/protocol";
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