import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadEnvelope } from "@cafe/protocol";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import { CafeClient, type OrderHandle } from "@cafe/protocol/client";
import { afterEach, expect, it, vi } from "vitest";
import { FAST, identity, startDaemon, waitFor } from "./helpers.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
type Ref = { threadId: string; orderId: string };

it("records distinct receipt, ACK, claim and execution on the JSONL Order path", async () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-order-baseline-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const timing = { ...FAST, ackTimeoutMs: 8000, heartbeatIntervalMs: 15_000, unicastDeadlineMs: 30_000 };
  let daemon = await startDaemon("order-baseline", { home, mode: "root", timing });
  cleanup.push(daemon.stop);
  const workerState = join(home, "worker-resume.json");
  const askerState = join(home, "asker-resume.json");
  const deliveries: OrderHandle[] = [];
  const cancelled: Ref[] = [];
  const executed: Ref[] = [];
  const durable = async (name: string, file: string) => {
    const client = new CafeClient({ daemon: daemon.addr, resumeStore: managedAgentResumeStore(file) });
    cleanup.push(() => client.close());
    if (name === "worker") {
      client.onOrder((handle) => deliveries.push(handle));
      client.onCancel((event) => cancelled.push(event));
    }
    const record = await client.connect(identity(name));
    expect(record).toBeDefined();
    return { client, id: record!.agentId };
  };
  const journal = (ref: Ref) => {
    const meta = daemon.daemon.store.threads.get(ref.threadId);
    return meta ? daemon.daemon.store.readOrderEvents(meta.file, ref.orderId) : [];
  };
  const phases = (ref: Ref) => journal(ref).map(({ event }) => event.type);
  const record = (ref: Ref, phase: ThreadEnvelope["event"]["type"]) => journal(ref).find(({ event }) => event.type === phase);
  const delivered = async (ref: Ref, workerId: string, count = 1) => {
    await waitFor(() => deliveries.filter(({ order }) => order.orderId === ref.orderId).length >= count, 8000);
    const handles = deliveries.filter(({ order }) => order.orderId === ref.orderId);
    expect(handles).toHaveLength(count);
    const queue = managedAgentResumeStore(workerState)!.queue!;
    const pending = queue.list().filter(({ order }) => order.orderId === ref.orderId);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.order.threadId).toBe(ref.threadId);
    const assignmentId = pending[0]!.assignmentId;
    expect(daemon.daemon.store.getRecipientAssignmentReceipt(assignmentId)).toMatchObject({ assignmentId, agentId: workerId });
    expect(record(ref, "order.assigned")?.event).toMatchObject({ assignment: { assignmentId, targetAgentId: workerId } });
    expect(record(ref, "order.delivered")?.event).toMatchObject({ agentId: workerId, assignmentId });
    expect(queue.isClaimed(assignmentId)).toBe(false);
    expect(executed.some(({ orderId }) => orderId === ref.orderId)).toBe(false);
    return { handle: handles.at(-1)!, assignmentId };
  };
  const ack = async (handle: OrderHandle, assignmentId: string) => {
    await handle.ack();
    expect(phases(handle.order)).toContain("order.acked");
    expect(managedAgentResumeStore(workerState)!.queue!.isClaimed(assignmentId)).toBe(false);
  };
  const execute = async (handle: OrderHandle, assignmentId: string) => {
    expect(handle.markDispatched).toBeTypeOf("function");
    handle.markDispatched!();
    expect(managedAgentResumeStore(workerState)!.queue!.isClaimed(assignmentId)).toBe(true);
    expect(phases(handle.order)).not.toContain("order.replied");
    expect(executed.some(({ orderId }) => orderId === handle.order.orderId)).toBe(false);
    executed.push({ orderId: handle.order.orderId, threadId: handle.order.threadId });
    await handle.reply(`runtime executed: ${handle.order.body}`);
    await waitFor(() => phases(handle.order).includes("order.closed"));
  };
  const exactHttp = async (ref: Ref) => {
    const response = await fetch(`http://${daemon.addr}/api/threads/${ref.threadId}/result?orderId=${ref.orderId}`);
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
  };

  const firstAsker = await durable("asker", askerState);
  const firstWorker = await durable("worker", workerState);
  const first = await firstAsker.client.ask({ to: "worker", body: "first question" });
  const initial = await delivered(first, firstWorker.id);
  expect(phases(first)).not.toContain("order.acked");
  await ack(initial.handle, initial.assignmentId);
  firstWorker.client.close();
  firstAsker.client.close();
  await daemon.stop();
  daemon = await startDaemon("order-baseline", { home, mode: "root", timing });
  cleanup.push(daemon.stop);
  const asker = await durable("asker", askerState);
  const worker = await durable("worker", workerState);
  expect(asker.id).toBe(firstAsker.id);
  expect(worker.id).toBe(firstWorker.id);
  const resumed = await delivered(first, worker.id, 2);
  expect(resumed.assignmentId).toBe(initial.assignmentId);
  await execute(resumed.handle, resumed.assignmentId);
  expect(phases(first)).toEqual(["order.created", "order.routed", "order.assigned", "order.delivered", "order.acked", "order.replied", "order.closed"]);

  const follow = await asker.client.ask({ threadId: first.threadId, body: "distinct follow-up" });
  expect(follow.threadId).toBe(first.threadId);
  expect(follow.orderId).not.toBe(first.orderId);
  const next = await delivered(follow, worker.id);
  await ack(next.handle, next.assignmentId);
  await execute(next.handle, next.assignmentId);
  expect(await exactHttp(first)).toMatchObject({ status: "done", order: { body: "first question" }, replies: [{ text: "runtime executed: first question" }] });
  expect(await exactHttp(follow)).toMatchObject({ status: "done", order: { body: "distinct follow-up" }, replies: [{ text: "runtime executed: distinct follow-up" }] });
  await expect(asker.client.orderResult(first.threadId, first.orderId)).resolves.toMatchObject({ orderId: first.orderId, status: "done", replies: [{ text: "runtime executed: first question" }] });
  await expect(worker.client.orderResult(first.threadId, first.orderId)).rejects.toMatchObject({ code: "not_found" });

  const stopped = await asker.client.ask({ to: "worker", body: "cancel before execution" });
  const held = await delivered(stopped, worker.id);
  await ack(held.handle, held.assignmentId);
  await asker.client.cancel(stopped.threadId, stopped.orderId);
  await waitFor(() => cancelled.some(({ orderId }) => orderId === stopped.orderId));
  expect(phases(stopped)).toContain("order.cancelled");
  expect(phases(stopped)).not.toContain("order.replied");
  expect(await exactHttp(stopped)).toMatchObject({ status: "cancelled", replies: [] });
  expect(managedAgentResumeStore(workerState)!.queue!.list()).not.toEqual(expect.arrayContaining([expect.objectContaining({ assignmentId: held.assignmentId })]));
  expect(executed.map(({ orderId }) => orderId)).toEqual([first.orderId, follow.orderId]);

  worker.client.close();
  asker.client.close();
  await daemon.stop();
  daemon = await startDaemon("order-baseline", { home, mode: "root", timing });
  cleanup.push(daemon.stop);
  const reopenedAsker = await durable("asker", askerState);
  const reopenedWorker = await durable("worker", workerState);
  expect(reopenedAsker.id).toBe(firstAsker.id);
  expect(reopenedWorker.id).toBe(firstWorker.id);
  expect(await exactHttp(first)).toMatchObject({ status: "done", order: { body: "first question" } });
  expect(await exactHttp(follow)).toMatchObject({ status: "done", order: { body: "distinct follow-up" } });
  expect(await exactHttp(stopped)).toMatchObject({ status: "cancelled", replies: [] });
  const read = vi.spyOn(daemon.daemon.store, "readOrderEvents");
  try {
    await expect(reopenedAsker.client.orderResult(first.threadId, first.orderId)).resolves.toMatchObject({ orderId: first.orderId, replies: [{ text: "runtime executed: first question" }], declines: [] });
    expect(read.mock.calls.filter(([, orderId]) => orderId === first.orderId)).toHaveLength(1);
  } finally {
    read.mockRestore();
  }
  await expect(reopenedWorker.client.orderResult(first.threadId, first.orderId)).rejects.toMatchObject({ code: "not_found" });
}, 30_000);

it.each([false, true])("distinguishes failed JSONL creation from failed post-append projection (appended: %s)", async (appended) => {
  const daemon = await startDaemon("journal-boundary", { mode: "root" });
  cleanup.push(daemon.stop);
  let seenCreation: { file: string; env: ThreadEnvelope } | undefined;
  const store = daemon.daemon.store;
  const append = store.appendEvent.bind(store);
  const published: string[] = [];
  daemon.daemon.on("thread", ({ eventId }) => published.push(eventId));
  const io = vi.spyOn(store, "appendEvent").mockImplementation((file, env) => {
    if (env.event.type === "order.created") {
      seenCreation = { file, env };
      if (!appended) throw new Error("fixture: before JSONL append");
    }
    return append(file, env);
  });
  const projection = appended ? vi.spyOn(store, "putThread").mockImplementationOnce(() => { throw new Error("fixture: after JSONL append"); }) : undefined;
  try {
    const response = await fetch(`http://${daemon.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": "c".repeat(64) },
      body: JSON.stringify({ to: "no-runtime", body: "boundary marker" }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ message: appended ? "fixture: after JSONL append" : "fixture: before JSONL append" });
    expect(seenCreation).toBeDefined();
    const { file, env } = seenCreation!;
    const journal = existsSync(file) ? readFileSync(file, "utf8") : "";
    // Round 93 (events/journal core §3.4): a failure after the append rolls the append back with it,
    // so both boundaries leave neither a journal line nor an authority row.
    expect(journal).toBe("");
    expect(store.findEventById(file, env.eventId)).toBeUndefined();
    expect(store.threads.get(env.threadId)).toBeUndefined();
    expect(published).not.toContain(env.eventId);
  } finally {
    projection?.mockRestore();
    io.mockRestore();
  }
});
