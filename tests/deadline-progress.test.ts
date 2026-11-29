import { afterEach, describe, expect, it, vi } from "vitest";
import { CafeClient, keepAlive } from "@cafe/protocol/client";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAST, customer, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";

// #181/#156: the deadline was absolute from `order.createdAt`, so a Barista that acked and
// heartbeated every interval for real work was still failed at the deadline, and the late reply was
// kept but the Thread stayed failed. A deadline now measures progress: ack/heartbeat refresh an idle
// window, and a separate hard cap still bounds a leaked Order.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.useRealTimers();
});

describe("deadline measures progress, not wall clock (#181)", () => {
  it("keeps a heartbeating Order open past the idle window and records its reply as done", async () => {
    const d = await startDaemon("progress-beat", {
      mode: "root",
      timing: { ...FAST, unicastDeadlineMs: 1500, heartbeatIntervalMs: 200 },
    });
    cleanup.push(d.stop);
    const b = new CafeClient({ daemon: d.addr });
    let handle: import("@cafe/protocol/client").OrderHandle | undefined;
    let stopBeat = () => {};
    const acked = new Promise<void>((resolve) => {
      b.onOrder((h) => {
        handle = h;
        void (async () => {
          await h.ack();
          const timer = setInterval(() => void h.heartbeat().catch(() => {}), 200);
          stopBeat = () => clearInterval(timer);
          resolve();
        })();
      });
    });
    await b.connect(identity("slow"));
    cleanup.push(() => { stopBeat(); b.close(); });
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const res = await c.ask({ body: "long job", to: "slow" });
    await acked;
    // Work longer than the idle window while heartbeating.
    await new Promise((r) => setTimeout(r, 2200));
    expect(d.daemon.thread(res.threadId)?.meta.status).toBe("working");
    await handle!.reply("finished after real work");
    await waitFor(() => d.daemon.thread(res.threadId)?.meta.status === "done", 3000);
  });

  // Review finding: `armDeadline` used the unicast idle window for every mode, so a broadcast's
  // 120 s deadline became 2 h and `collect: all` skips no longer fired on time.
  it("keeps a broadcast's own deadline, not the unicast idle window", async () => {
    const d = await startDaemon("progress-broadcast", {
      mode: "root",
      timing: { ...FAST, unicastDeadlineMs: 60 * 60_000, broadcastDeadlineMs: 400, heartbeatIntervalMs: 150 },
    });
    cleanup.push(d.stop);
    const b = new CafeClient({ daemon: d.addr });
    let stopBeat = () => {};
    b.onOrder((h) => void (async () => {
      await h.ack();
      stopBeat = keepAlive(h, 150);
    })());
    await b.connect(identity("quiet"));
    cleanup.push(() => { stopBeat(); b.close(); });
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const started = Date.now();
    const res = await c.ask({ body: "everyone", broadcast: true });
    const elapsed = Date.now() - started;
    const events = await untilClosed(c, res.threadId, res.orderId, 3000);
    expect(events.some((e) => e.event.type === "order.failed" || e.event.type === "order.closed")).toBe(true);
    // Well past the 400 ms broadcast deadline, not the hour-long unicast window.
    expect(elapsed).toBeLessThan(5000);
  });

  // Review finding: heartbeats are not persisted, so after a restart the journal's last ack can be
  // older than the idle window and a live, heartbeating Barista would be failed instantly. Recovery
  // gives a still-acked target one fresh idle window from the restart; its heartbeat lease still
  // catches a dead one.
  it("does not fail a live Order instantly after a daemon restart", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-restart-deadline-"));
    const d = await startDaemon("restart-deadline", { mode: "root", home, timing: { ...FAST, unicastDeadlineMs: 900 } });
    const b = new CafeClient({ daemon: d.addr });
    let handle: import("@cafe/protocol/client").OrderHandle | undefined;
    let stopBeat = () => {};
    b.onOrder((h) => {
      handle = h;
      void (async () => {
        await h.ack();
        stopBeat = keepAlive(h, 150);
      })();
    });
    await b.connect(identity("steady"));
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "slow but alive", to: "steady" });
    await waitFor(() => d.daemon.thread(res.threadId)?.meta.status === "working", 2000);
    const port = d.server.port;
    b.close();
    stopBeat();
    await d.stop();
    // Past the idle window, a plain restart would compute an already-expired deadline.
    await new Promise((r) => setTimeout(r, 1200));
    const restored = await startDaemon("restart-deadline", { mode: "root", home, port, timing: { ...FAST, unicastDeadlineMs: 900 } });
    cleanup.push(restored.stop);
    const again = new CafeClient({ daemon: restored.addr });
    cleanup.push(() => again.close());
    again.onOrder((h) => { void h.ack(); stopBeat = keepAlive(h, 150); });
    await again.connect(identity("steady"));
    // It may still be working; it must not immediately be a deadline failure.
    await new Promise((r) => setTimeout(r, 300));
    const status = restored.daemon.thread(res.threadId)?.meta.status;
    expect(status).not.toBe("failed");
    if (handle) void handle.reply("finished").catch(() => {});
  });

  it("fails a silent Order with deadline_idle, not a bare deadline", async () => {
    const d = await startDaemon("progress-idle", { mode: "root", timing: { ...FAST, unicastDeadlineMs: 400 } });
    cleanup.push(d.stop);
    const b = new CafeClient({ daemon: d.addr });
    b.onOrder((h) => void h.ack());
    await b.connect(identity("silent"));
    cleanup.push(() => b.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "silent worker", to: "silent" });
    const events = await untilClosed(c, res.threadId, res.orderId, 5000);
    const failure = events.find((e) => e.event.type === "order.failed")?.event as { reason?: string } | undefined;
    expect(failure?.reason).toMatch(/deadline_idle|no progress/);
  });
});