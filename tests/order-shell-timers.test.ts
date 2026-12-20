import { describe, expect, it } from "vitest";
import { CafeClient, keepAlive } from "@cafe/protocol/client";
import type { OrderHandle } from "@cafe/protocol/client";
import { FAST, customer, identity, startDaemon, waitFor, useCleanup } from "./helpers.ts";
import { restartableRoot } from "./harness/pair.ts";

/**
 * Round 89 (#319 v6 P1.5): the Order shell owns `Tracking.timers` / `.deadline` / `.grace`.
 *
 * Every timer is armed by a shell method and cleared by another. Two lifecycle ends matter:
 * `stop()` must clear all of them (a leaked timer fires `orderInput` after the store closed), and
 * `recover()` must rebuild only what the folded state still asks for. Round 170: that includes the
 * grace window — its boundary is the first final's journal time plus graceMs, a durable fact.
 *
 * Node marks a cleared timer's handle `_destroyed`; that is the assertion, not a wait for effects.
 */

const cleanup = useCleanup();

type Timer = { _destroyed?: boolean };
type TimerSet = { timers: Map<string, Timer>; deadline?: Timer; grace?: Timer; armedDeadlineAt?: number; armedGraceAt?: number };
/** The shell keeps timers per Order; a test may look at them, but never mutate them. */
const trackingOf = (d: { daemon: unknown }, orderId: string): TimerSet | undefined =>
  ((d.daemon as { tracking: Map<string, TimerSet> }).tracking).get(orderId);
const destroyed = (t: Timer | undefined) => t === undefined || t._destroyed === true;

/** A Root, one acked worker, and one open unicast Order with an armed ack lease. */
async function oneOrder() {
  const d = await startDaemon("shell", { mode: "root", timing: FAST });
  cleanup.push(d.stop);
  const b = new CafeClient({ daemon: d.addr });
  let stopBeat = () => {};
  b.onOrder((h) => void (async () => { await h.ack().catch(() => {}); stopBeat = keepAlive(h, FAST.heartbeatIntervalMs); })());
  await b.connect(identity("worker"));
  cleanup.push(() => { stopBeat(); b.close(); });
  const c = await customer(d.addr);
  cleanup.push(() => c.close());
  const res = await c.ask({ body: "work", to: "worker" });
  await waitFor(() => trackingOf(d, res.orderId)?.timers.size === 1, 2000);
  return { d, res, close: () => { stopBeat(); b.close(); } };
}

/** A restartable Root and a broadcast Order where the first answer opens a live grace window. */
async function withGrace() {
  const root = await restartableRoot({ host: "shell", timing: { ...FAST, broadcastDeadlineMs: 60_000 } });
  cleanup.push(root.close);
  const d = root.current();
  const b = new CafeClient({ daemon: d.addr });
  let handle: OrderHandle | undefined;
  let stopBeat = () => {};
  b.onOrder((h) => void (async () => {
    if (!handle) { handle = h; await h.ack().catch(() => {}); stopBeat = keepAlive(h, FAST.heartbeatIntervalMs); } else await h.ack().catch(() => {});
  })());
  await b.connect(identity("worker"));
  const b2 = new CafeClient({ daemon: d.addr });
  b2.onOrder((h) => void h.ack().catch(() => {}));
  await b2.connect(identity("worker2"));
  await waitFor(() => d.daemon.registry.all().filter((r) => r.name.startsWith("worker")).length === 2, 3000);
  const c = await customer(d.addr);
  cleanup.push(() => { stopBeat(); b.close(); b2.close(); c.close(); });
  const res = await c.ask({ body: "fan out", broadcast: true });
  await waitFor(() => handle !== undefined, 3000);
  // The first answer is what arms grace; the second target stays pending.
  await handle!.reply("first answer");
  await waitFor(() => trackingOf(d, res.orderId)?.grace !== undefined, 3000);
  return { root, d, res, stopBeat, close: () => { stopBeat(); b.close(); b2.close(); } };
}

describe("Order shell timer ownership (#319 v6 P1.5)", () => {
  it("stop() clears every timer it armed", async () => {
    const { d, res, close } = await oneOrder();
    const t = trackingOf(d, res.orderId)!;
    expect(t.timers.size).toBe(1);
    expect(destroyed(t.deadline)).toBe(false);
    close();
    await d.stop();
    // The in-map leases and the single-shot timers are both cleared. `stop()` sets `stopped`, so a
    // surviving timer could only fire into a closed store; this asserts it cannot.
    expect([...t.timers.values()].every((timer) => timer._destroyed === true)).toBe(true);
    expect(t.timers.size === 0 || [...t.timers.values()].every(destroyed)).toBe(true);
    expect(destroyed(t.deadline)).toBe(true);
    expect(destroyed(t.grace)).toBe(true);
  }, 30_000);

  it("recover() re-arms the grace window at the boundary the journal gives", async () => {
    const { root, d, res, close } = await withGrace();
    const t = trackingOf(d, res.orderId)!;
    const boundary = t.armedGraceAt!;
    expect(boundary).toBeGreaterThan(Date.now());
    close();
    await root.restart();
    const again = root.current();
    const restored = trackingOf(again, res.orderId);
    // Same window as before the restart: neither dropped (the Order would wait for its deadline) nor
    // restarted from now.
    expect(restored?.armedGraceAt ?? again.daemon.thread(res.threadId)?.meta.closedAt).toBeDefined();
    if (restored) expect(restored.armedGraceAt).toBe(boundary);
  }, 30_000);

  it("a restart after the grace moment closes the Order and leaves the acknowledged member unanswered", async () => {
    const { root, res, close } = await withGrace();
    close();
    await root.restart();
    const again = root.current();
    await waitFor(() => again.daemon.thread(res.threadId)?.meta.status === "done", 5000);
    expect(again.daemon.thread(res.threadId)!.meta.targetStates?.map((s) => s.state).sort()).toEqual(["replied", "unanswered"]);
  }, 30_000);
});
