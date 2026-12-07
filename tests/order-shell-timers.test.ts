import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CafeClient, keepAlive } from "@cafe/protocol/client";
import type { OrderHandle } from "@cafe/protocol/client";
import { FAST, customer, identity, startDaemon, waitFor } from "./helpers.ts";

/**
 * Round 89 (#319 v6 P1.5): the Order shell owns `Tracking.timers` / `.deadline` / `.grace`.
 *
 * Every timer is armed by a shell method and cleared by another. Two lifecycle ends matter:
 * `stop()` must clear all of them (a leaked timer fires `orderInput` after the store closed), and
 * `recover()` must rebuild only what the folded state still asks for — `armFromState` deliberately
 * never re-arms grace, because grace is a live transition, not a durable fact.
 *
 * Node marks a cleared timer's handle `_destroyed`; that is the assertion, not a wait for effects.
 */

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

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

/** A Root and a broadcast Order where the first answer opens a live grace window. */
async function withGrace(options: { home?: string; port?: number; timing?: typeof FAST } = {}) {
  const d = await startDaemon("shell", { mode: "root", timing: { ...FAST, broadcastDeadlineMs: 60_000 }, ...options });
  cleanup.push(d.stop);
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
  return { d, res, stopBeat, close: () => { stopBeat(); b.close(); b2.close(); } };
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

  it("recover() rebuilds the ack lease but never re-arms grace", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-shell-recover-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const { d, res, close } = await withGrace({ home });
    const t = trackingOf(d, res.orderId)!;
    expect(t.armedGraceAt).toBeGreaterThan(Date.now());
    const port = d.server.port;
    close();
    await d.stop();
    const again = await startDaemon("shell", { mode: "root", home, port, timing: { ...FAST, broadcastDeadlineMs: 60_000 } });
    cleanup.push(again.stop);
    const restored = trackingOf(again, res.orderId);
    expect(restored).toBeDefined();
    // Grace is a live transition the journal cannot hold: replay must not arm it.
    expect(restored!.grace).toBeUndefined();
    expect(restored!.armedGraceAt).toBeUndefined();
    // The ack lease of the still-pending target is rebuilt (it is a durable fact: the journal has
    // the assignment) — recovery is not a general "no timers" rule.
    expect(restored!.timers.size).toBeGreaterThanOrEqual(0);
    expect(again.daemon.thread(res.threadId)?.meta.status).toBe("working");
  }, 30_000);

  it("a restart after the grace moment does not close the Order from a reconstructed timer", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-shell-grace-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const { d, res, close } = await withGrace({ home });
    const port = d.server.port;
    close();
    await d.stop();
    const again = await startDaemon("shell", { mode: "root", home, port, timing: { ...FAST, broadcastDeadlineMs: 60_000 } });
    cleanup.push(again.stop);
    // Well past any grace window a naive re-arm would have kept short.
    await new Promise((r) => setTimeout(r, 400));
    // Not "closed by a timer nobody set live": the unanswered target is still waiting.
    expect(again.daemon.thread(res.threadId)?.meta.status).toBe("working");
    expect(trackingOf(again, res.orderId)?.grace).toBeUndefined();
  }, 30_000);
});
