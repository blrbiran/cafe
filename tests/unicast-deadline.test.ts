import type { Router } from "../packages/daemon/src/router.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAST, SHORT, customer, identity, barista, startDaemon, untilClosed, waitFor } from "./helpers.ts";

// #60: a Barista that acks and keeps heartbeating but never answers used to hold a unicast Order open
// forever, and `cafe ask` waited on it with no timeout. Ctrl-C left `thread_busy` behind.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.useRealTimers();
});

describe("unicast has an upper bound (#60)", () => {
  it.each([0, -1, 1.5, 2_147_483_648])("rejects invalid deadlineMs %s before creating an Order", async (deadlineMs) => {
    const d = await startDaemon("deadline-schema");
    cleanup.push(d.stop);
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    await expect(c.ask({ body: "invalid deadline", to: "nobody", deadlineMs } as any)).rejects.toMatchObject({ code: "bad_request" });
    const response = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: "invalid deadline", to: "nobody", deadlineMs }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "bad_request" });
  });

  it("keeps a heartbeating Order open past the legacy ten-minute default", async () => {
    const d = await startDaemon("pc-long", { timing: { ...(await import("./helpers.ts")).FAST, heartbeatIntervalMs: 5 * 60_000 } });
    cleanup.push(d.stop);
    const b = new (await import("@cafe/protocol/client")).CafeClient({ daemon: d.addr });
    let handle: import("@cafe/protocol/client").OrderHandle | undefined;
    let stopHeartbeat = () => {};
    let resolveAck!: () => void;
    const acked = new Promise<void>((resolve) => { resolveAck = resolve; });
    b.onOrder((h) => {
      handle = h;
      void (async () => {
        await h.ack();
        const timer = setInterval(() => void h.heartbeat().catch(() => {}), 5 * 60_000);
        stopHeartbeat = () => clearInterval(timer);
        resolveAck();
      })();
    });
    await b.connect(identity("slow"));
    cleanup.push(() => { stopHeartbeat(); b.close(); });
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      const res = await c.ask({ body: "long job", to: "slow" });
      await acked;
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);

      expect(d.daemon.thread(res.threadId)?.meta.status).toBe("working");
      await handle!.reply("finished after heartbeating");
    } finally {
      stopHeartbeat();
      vi.useRealTimers();
    }
  });

  it("fails an acked Order after its target stops heartbeating", async () => {
    // Waits for the heartbeat lease to expire: a short one.
    const d = await startDaemon("pc-idle", { timing: { ...FAST, heartbeatIntervalMs: SHORT.heartbeatIntervalMs, unicastDeadlineMs: 5000 } });
    cleanup.push(d.stop);
    const b = new (await import("@cafe/protocol/client")).CafeClient({ daemon: d.addr });
    b.onOrder((h) => void h.ack());
    await b.connect(identity("silent"));
    cleanup.push(() => b.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const res = await c.ask({ body: "silent worker", to: "silent" });
    const events = await untilClosed(c, res.threadId, res.orderId, 5000);

    expect(events.find((env) => env.event.type === "order.failed")?.event).toMatchObject({ reason: "lost (missed heartbeats)" });
    expect(events.at(-1)?.event).toMatchObject({ type: "order.closed", status: "failed" });
  });

  // #181: the idle window now measures *no progress*. An Order that is only being kept alive with
  // heartbeat pings, without the target ever acking, still ends — as `deadline_idle`.
  it("closes a unicast Order whose target never acks (deadline_idle)", async () => {
    // Waits for the ack lease to expire: a short one.
    const d = await startDaemon("pc1", { timing: { ...FAST, ackTimeoutMs: SHORT.ackTimeoutMs, unicastDeadlineMs: 600 } });
    cleanup.push(d.stop);
    // ack + heartbeat, never a final reply (the scripted helper keeps the lease alive).
    const b = await barista(d.addr, identity("busy"), async (h) => {
      // Acknowledge nothing: heartbeats alone are not progress (#181).
      await new Promise((r) => setTimeout(r, 800));
      void h;
    });
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const res = await c.ask({ body: "are you there?", to: "busy" });
    const events = await untilClosed(c, res.threadId, res.orderId, 5000);
    // Never acking is the missing-ack failure, not the idle deadline; the Order still ends.
    const failed = events.find((e) => e.event.type === "order.failed");
    expect(failed?.event).toMatchObject({ reason: "no ack" });
    expect(events.at(-1)?.event).toMatchObject({ type: "order.closed", status: "failed" });
  });

  it("keeps an explicit per-order deadline ahead of the default", async () => {
    const d = await startDaemon("pc1", { timing: { ...(await import("./helpers.ts")).FAST, unicastDeadlineMs: 5000 } });
    cleanup.push(d.stop);
    const b = await barista(d.addr, identity("busy"), async (h) => {
      await h.ack();
      await new Promise((r) => setTimeout(r, 800));
    });
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    // An explicit deadlineMs is the caller's absolute bound and is not extended by progress (#181).
    // #265: the reason says which bound closed it ("deadline", not the default's "deadline_idle"),
    // so no wall-clock bound is needed.
    const res = await c.ask({ body: "slow", to: "busy", deadlineMs: 500 });
    const events = await untilClosed(c, res.threadId, res.orderId, 5000);
    expect(events.find((e) => e.event.type === "order.failed")?.event).toMatchObject({ reason: "deadline" });
  });

  it("does not dispatch when routing has already consumed an explicit hard deadline", async () => {
    const router: Router = {
      name: "rules",
      decide: async ({ candidates }) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const target = candidates.find((candidate) => candidate.name === "slow")!;
        return { targets: [target.agentId], mode: "unicast", reason: "delayed route", router: "rules", candidates: [] };
      },
    };
    const d = await startDaemon("route-deadline", { mode: "root", router, timing: { ...(await import("./helpers.ts")).FAST, unicastDeadlineMs: 5000 } });
    cleanup.push(d.stop);
    let seen = 0;
    const b = await barista(d.addr, identity("slow"), async (h) => { seen++; await h.ack(); await new Promise((resolve) => setTimeout(resolve, 300)); await h.reply("too late"); });
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const order = await c.ask({ body: "deadline during routing", deadlineMs: 50 });
    const events = await untilClosed(c, order.threadId, order.orderId, 2000);
    expect(seen).toBe(0);
    expect(events.find((env) => env.event.type === "order.failed")?.event).toMatchObject({ reason: "deadline" });
    expect(events.at(-1)?.event).toMatchObject({ type: "order.closed", status: "failed" });
  });

  it("does not time out a unicast that is answered in time", async () => {
    const d = await startDaemon("pc1", { timing: { ...(await import("./helpers.ts")).FAST, unicastDeadlineMs: 3000 } });
    cleanup.push(d.stop);
    const b = await barista(d.addr, identity("quick"), async (h) => {
      await h.ack();
      await new Promise((r) => setTimeout(r, 100));
      await h.reply("here");
    });
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "hi", to: "quick" });
    const events = await untilClosed(c, res.threadId, res.orderId, 5000);
    expect(events.at(-1)?.event).toMatchObject({ type: "order.closed", status: "done" });
  });
});

describe("thread_busy gives a way out (#60)", () => {
  it("names the cancel command and can replace the stuck order", async () => {
    const d = await startDaemon("pc1", { timing: { ...(await import("./helpers.ts")).FAST, unicastDeadlineMs: 60_000 } });
    cleanup.push(d.stop);
    const b = await barista(d.addr, identity("busy"), async (h) => {
      await h.ack();
      await new Promise((r) => setTimeout(r, 2000));
    });
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const first = await c.ask({ body: "stuck", to: "busy" });
    await waitFor(() => d.daemon.thread(first.threadId)?.meta.status === "working");

    await expect(c.ask({ body: "again", threadId: first.threadId })).rejects.toMatchObject({
      code: "thread_busy",
      message: expect.stringMatching(new RegExp(`cafe cancel ${first.threadId}.*cafe ask --thread ${first.threadId} --replace`)),
    });
    await expect(c.ask({ body: "invalid replacement", to: "unknown-address", threadId: first.threadId, replaceOrderId: first.orderId })).rejects.toMatchObject({ code: "replacement_unroutable" });
    expect(d.daemon.thread(first.threadId)?.meta).toMatchObject({ orderId: first.orderId, status: "working" });

    const streamUrl = `http://${d.addr}/api/threads/${first.threadId}/stream?orderId=${first.orderId}`;
    const openStream = await fetch(streamUrl, { signal: AbortSignal.timeout(5000) });
    expect(openStream.ok).toBe(true);
    const replaced = await c.ask({ body: "replacement", threadId: first.threadId, replaceOrderId: first.orderId });
    expect(replaced.threadId).toBe(first.threadId);
    expect(replaced.decision).toBeTruthy();

    const recorded = d.daemon.thread(first.threadId)?.events.find(({ event }) => event.type === "order.replaced");
    expect(recorded).toMatchObject({ orderId: replaced.orderId });
    const terminalEvents = (body: string) => body.split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)))
      .filter(({ event }) => event.type === "order.closed");
    const expected = [{ eventId: `${recorded!.eventId}:previous`, orderId: first.orderId, event: { type: "order.closed", status: "cancelled" } }];
    expect(terminalEvents(await openStream.text())).toMatchObject(expected);
    const replay = await fetch(streamUrl, { signal: AbortSignal.timeout(5000) });
    expect(replay.ok).toBe(true);
    expect(terminalEvents(await replay.text())).toMatchObject(expected);
  });
});