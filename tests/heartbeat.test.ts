import { describe, expect, it } from "vitest";
import { CafeClient, keepAlive } from "@cafe/protocol/client";
import { customer, FAST, SHORT, identity, startDaemon, untilClosed } from "./helpers.ts";

/**
 * #6 regression: a Barista that acks and then works longer than the daemon's
 * lease must survive on the default heartbeat path. This daemon's lease is
 * SHORT.heartbeatIntervalMs × HEARTBEAT_MISSES = 600 ms; without the test hook
 * (`CAFE_HEARTBEAT_INTERVAL_MS`, set in vitest.config.ts) `keepAlive()` used the
 * production 30 s interval and the Order was failed as "lost (missed heartbeats)".
 */
const workMs = SHORT.heartbeatIntervalMs * 4.5;

describe("heartbeat lease", () => {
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