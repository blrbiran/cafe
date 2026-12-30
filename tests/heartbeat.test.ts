import { describe, expect, it, vi } from "vitest";
import { CafeClient, keepAlive } from "@cafe/protocol/client";
import type { OrderHandle } from "@cafe/protocol/client";
import { customer, FAST, SHORT, identity, startDaemon, untilClosed, useCleanup, waitFor } from "./helpers.ts";

const cleanup = useCleanup();

async function acceptedOrder(deadlineMs?: number) {
  const interval = SHORT.heartbeatIntervalMs;
  const root = await startDaemon("stalled", { mode: "root", timing: { ...FAST, heartbeatIntervalMs: interval } });
  cleanup.push(root.stop);
  const agent = new CafeClient({ daemon: root.addr });
  cleanup.push(() => agent.close());
  let accepted!: (h: OrderHandle) => void;
  const delivery = new Promise<OrderHandle>((resolve) => { accepted = resolve; });
  agent.onOrder((h) => { void h.ack().then(() => accepted(h)); });
  await agent.connect(identity("worker"));
  const asker = await customer(root.addr);
  cleanup.push(() => asker.close());
  const order = await asker.ask({ body: "work", to: "worker", deadlineMs });
  const h = await delivery;
  return { interval, h, order, root, finished: () => untilClosed(asker, order.threadId, order.orderId) };
}

// Simulate the whole local loop becoming unschedulable, not merely an absent heartbeat.
const pauseLoop = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/**
 * #6 regression: a Barista that acks and then works longer than the daemon's
 * lease must survive on the default heartbeat path. This daemon's lease is
 * SHORT.heartbeatIntervalMs × HEARTBEAT_MISSES = 600 ms; without the test hook
 * (`CAFE_HEARTBEAT_INTERVAL_MS`, set in vitest.config.ts) `keepAlive()` used the
 * production 30 s interval and the Order was failed as "lost (missed heartbeats)".
 */
const workMs = SHORT.heartbeatIntervalMs * 4.5;

describe("heartbeat lease", () => {
  it("lets the original assignment resume after the local loop missed its lease", async () => {
    const { interval, h, finished } = await acceptedOrder();
    const stop = keepAlive(h, interval);
    cleanup.push(stop);
    pauseLoop(interval * 4);
    // The daemon's pre-existing expiry timer is eligible before this client I/O.
    await new Promise((resolve) => setTimeout(resolve, interval));
    await h.reply("continued original work");
    const events = await finished();
    expect(events.some(({ event }) => event.type === "order.failed")).toBe(false);
    expect(events.at(-1)?.event).toMatchObject({ type: "order.closed", status: "done" });
  });

  it("identifies missing exact heartbeats after giving the local pause one recovery window", async () => {
    const { interval, finished } = await acceptedOrder();
    pauseLoop(interval * 4);
    const events = await finished();
    expect(events.find(({ event }) => event.type === "order.failed")?.event).toMatchObject({ reason: "lost (missed heartbeats after a local pause)" });
  });

  it.each(["monotonic", "wall"])("does not renew an expired recovery window (%s clock)", async (clock) => {
    const { interval, h, finished } = await acceptedOrder();
    pauseLoop(interval * 4);
    // Allow the crossed lease callback to arm recovery, not expire it yet.
    await new Promise((resolve) => setTimeout(resolve, interval));
    const read = clock === "monotonic" ? performance : Date;
    const realNow = read.now.bind(read);
    const advanced = vi.spyOn(read, "now").mockImplementation(() => realNow() + interval * 4);
    try {
      // This request is delivered before the Node timer knows it is late on the clock.
      await h.heartbeat();
      const events = await finished();
      expect(events.find(({ event }) => event.type === "order.failed")?.event).toMatchObject({ reason: "lost (missed heartbeats after a local pause)" });
    } finally {
      advanced.mockRestore();
    }
  });

  it("settles an unchanged explicit deadline before a recovered heartbeat lease", async () => {
    const { interval, finished } = await acceptedOrder(SHORT.heartbeatIntervalMs * 3.5);
    pauseLoop(interval * 4);
    const events = await finished();
    expect(events.find(({ event }) => event.type === "order.failed")?.event).toMatchObject({ reason: "deadline" });
  });
  it("records a cross-Host final after the already due cutoff, even if I/O is dispatched first", async () => {
    const root = await startDaemon("cutoff-root", { mode: "root" });
    cleanup.push(root.stop);
    const far = await startDaemon("cutoff-far", { config: { root: root.addr } });
    cleanup.push(far.stop);
    const agent = new CafeClient({ daemon: far.addr });
    cleanup.push(() => agent.close());
    let accepted!: (h: OrderHandle) => void;
    const delivery = new Promise<OrderHandle>((resolve) => { accepted = resolve; });
    agent.onOrder((h) => { void h.ack().then(() => accepted(h)); });
    await agent.connect(identity("worker"));
    await waitFor(() => root.daemon.registry.all().some((r) => r.name === "worker"));
    const asker = await customer(root.addr);
    cleanup.push(() => asker.close());
    const { threadId, orderId } = await asker.ask({ body: "work", to: "worker", deadlineMs: 30_000 });
    const h = await delivery;
    await waitFor(() => root.daemon.thread(threadId)?.meta.targetStates?.[0]?.state === "acked");
    const realNow = Date.now.bind(Date);
    const wall = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60_000);
    try {
      await h.reply("arrived after the cutoff");
      await untilClosed(asker, threadId, orderId);
      await waitFor(() => !!root.daemon.thread(threadId)?.meta.replies.length);
      const final = root.daemon.thread(threadId)!;
      expect(final.meta).toMatchObject({ status: "failed", replies: [{ text: "arrived after the cutoff", late: true }] });
    } finally {
      wall.mockRestore();
    }
  });

  it("retries a due failure that could not be written without dropping its close", async () => {
    const { interval, root, finished } = await acceptedOrder(SHORT.heartbeatIntervalMs * 3.5);
    const write = vi.spyOn(root.daemon.store, "group").mockImplementationOnce(() => { throw new Error("injected failure before the verdict write"); });
    try {
      pauseLoop(interval * 4);
      const events = await finished();
      expect(events.filter(({ event }) => event.type === "order.failed").map(({ event }) => event)).toEqual([
        expect.objectContaining({ reason: "deadline" }),
      ]);
      expect(events.at(-1)?.event).toMatchObject({ type: "order.closed", status: "failed" });
    } finally { write.mockRestore(); }
  });

  it("keeps an acked Order alive when the Bridge uses the default interval", async () => {
    // Tests the heartbeat lease: the short one, so the work outlasts it quickly.
    const root = await startDaemon("root", { mode: "root", timing: { ...FAST, heartbeatIntervalMs: SHORT.heartbeatIntervalMs } });
    const barista = new CafeClient({ daemon: root.addr });
    barista.onOrder((h) => {
      // Mirrors bridge/barista.ts: no explicit interval, so the default applies.
      const stop = keepAlive(h);
      void (async () => {
        await h.ack();
        await new Promise((r) => setTimeout(r, workMs));
        await h.reply("late answer");
      })()
        .catch(() => {})
        .finally(stop);
    });
    await barista.connect(identity("slow"));

    const asker = await customer(root.addr);
    const liveHeartbeats = new Set<string>();
    root.daemon.on("thread", ({ orderId, event }) => {
      if (event.type === "order.heartbeat") liveHeartbeats.add(orderId);
    });
    const res = await asker.ask({ body: "are you still there?", to: "slow" });
    const events = await untilClosed(asker, res.threadId, res.orderId, workMs + 12_000);
    const types = events.map((e) => e.event.type);

    expect(types).toContain("order.replied");
    expect(types).not.toContain("order.failed");
    expect(liveHeartbeats.has(res.orderId)).toBe(true);
    const meta = root.daemon.store.threads.get(res.threadId);
    expect(meta).toBeDefined();
    const journal = root.daemon.store.readOrderEvents(meta!.file, res.orderId);
    expect(journal.map(({ event }) => event.type)).toContain("order.closed");
    expect(journal.map(({ event }) => event.type)).not.toContain("order.heartbeat");

    barista.close();
    await asker.close();
    await root.stop();
  }, workMs + 20_000);
});