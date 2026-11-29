import { afterEach, describe, expect, it, vi } from "vitest";
import { CafeClient } from "@cafe/protocol/client";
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