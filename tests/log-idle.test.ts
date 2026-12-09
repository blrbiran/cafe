import { describe, expect, it, vi } from "vitest";
import { FAST, barista, customer, identity, startDaemon, untilClosed, useCleanup, waitFor } from "./helpers.ts";

/**
 * #319 v16 §4.9, N15 (rev.7 M9; was `replication-cursor`'s idle case): after a live Order, 10 s of
 * idle on every Host means zero `log/*` frames, zero page or history requests, and zero writes to
 * `log_received` or `events` — no timer does replication work while nothing changes.
 */
const cleanup = useCleanup();
const timing = { ...FAST, linkConnectTimeoutMs: 300, linkIdleMs: 60_000 };

describe("idle links (#319 v16 §4.9, N15)", () => {
  it("10 s after a live Order: no log frame, no page request, no position or event write", async () => {
    const root = await startDaemon("iroot", { mode: "root", timing });
    cleanup.push(root.stop);
    const a = await startDaemon("ic1", { config: { root: root.addr }, timing });
    cleanup.push(a.stop);
    const b = await startDaemon("ic2", { config: { root: root.addr }, timing });
    cleanup.push(b.stop);
    await waitFor(() => a.daemon.rootOnline && b.daemon.rootOnline);
    const worker = await barista(b.addr, identity("idle-worker"));
    cleanup.push(() => worker.client.close());
    await waitFor(() => a.daemon.registry.all().some((r) => r.name === "idle-worker"));
    const c = await customer(a.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "live only", to: "idle-worker" });
    await untilClosed(c, res.threadId, res.orderId);
    const all = [root, a, b];
    await waitFor(() => all.every((d) => d.daemon.thread(res.threadId)?.meta.status === "done"), 5000);
    // Settled: every link live, every changed position written (a quiet one within 5 s).
    await waitFor(() => all.every((d) => {
      const links = d.daemon.replicationHealth().links;
      return links.outbound.every((l) => l.state === "live") && links.inbound.every((l) => l.state === "live")
        && d.daemon.logReceiver.all().every((r) => !r.dirty);
    }), 10_000);

    let traffic = 0;
    let writes = 0;
    for (const d of all) {
      const { logSender, logReceiver, store } = d.daemon;
      const page = logSender.handlePage.bind(logSender);
      vi.spyOn(logSender, "handlePage").mockImplementation((peer, raw, reply) => { traffic++; return page(peer, raw, reply); });
      const prior = logSender.handlePrior.bind(logSender);
      vi.spyOn(logSender, "handlePrior").mockImplementation((peer, raw, reply) => { traffic++; return prior(peer, raw, reply); });
      const append = logReceiver.handleAppend.bind(logReceiver);
      vi.spyOn(logReceiver, "handleAppend").mockImplementation((peer, frame) => { traffic++; return append(peer, frame); });
      const put = store.logReceived.put.bind(store.logReceived);
      vi.spyOn(store.logReceived, "put").mockImplementation((row) => { writes++; return put(row); });
      const appendEvent = store.appendEvent.bind(store);
      vi.spyOn(store, "appendEvent").mockImplementation((file, env) => { writes++; return appendEvent(file, env); });
    }
    const counts = () => all.map((d) => (d.daemon.store as unknown as { db: { prepare(sql: string): { get(): { n: number } } } }).db.prepare("SELECT COUNT(*) AS n FROM events").get().n);
    const before = counts();
    await new Promise((r) => setTimeout(r, 10_000));
    expect(traffic).toBe(0);
    expect(writes).toBe(0);
    expect(counts()).toEqual(before);
  }, 60_000);
});
