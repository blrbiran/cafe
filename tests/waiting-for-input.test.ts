import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChannelDigest } from "@cafe/protocol";
import { CafeClient, keepAlive } from "@cafe/protocol/client";
import { FAST, barista, customer, identity, startDaemon, untilClosed, waitFor, useCleanup } from "./helpers.ts";

/** v4-25 (#293 b/c): a member waiting at a dialog says so, in the Registry, digests and cancels. */
const cleanup = useCleanup();

describe("waitingFor (v4-25)", () => {
  it("is published with status, survives plain status calls, and clears when the dialog ends", async () => {
    const d = await startDaemon("wait1", { mode: "root" });
    cleanup.push(d.stop);
    const m = new CafeClient({ daemon: d.addr });
    cleanup.push(() => m.close());
    const rec = await m.connect(identity("dev"));
    const agent = () => d.daemon.registry.all().find((r) => r.agentId === rec!.agentId);
    await m.setStatus("busy");
    await m.setWaitingFor({ kind: "select", title: "Pick A or B", since: 1000 });
    await waitFor(() => agent()?.waitingFor?.title === "Pick A or B");
    // A plain status call from elsewhere in the session never wipes the dialog.
    await m.setStatus("busy");
    expect(agent()?.waitingFor?.title).toBe("Pick A or B");
    const api = await (await fetch(`http://${d.addr}/api/agents`)).json() as Array<{ agentId: string; waitingFor?: { title?: string } }>;
    expect(api.find((a) => a.agentId === rec!.agentId)?.waitingFor?.title).toBe("Pick A or B");
    await m.setWaitingFor(undefined);
    await waitFor(() => agent()?.waitingFor === undefined);
    expect(agent()?.status).toBe("busy");
  });

  it("strips control characters from a title before it reaches any terminal", async () => {
    const d = await startDaemon("wait6", { mode: "root" });
    cleanup.push(d.stop);
    const m = new CafeClient({ daemon: d.addr });
    cleanup.push(() => m.close());
    const rec = await m.connect(identity("dev"));
    await m.setWaitingFor({ kind: "select", title: "Pick\u001b]0;pwned\u0007 A", since: 3 });
    await waitFor(() => d.daemon.registry.all().find((r) => r.agentId === rec!.agentId)?.waitingFor?.since === 3);
    expect(d.daemon.registry.all().find((r) => r.agentId === rec!.agentId)!.waitingFor!.title).toBe("Pick ]0;pwned  A");
  });

  it("drops an invalid waitingFor (an over-long title is refused, not stored)", async () => {
    const d = await startDaemon("wait2", { mode: "root" });
    cleanup.push(d.stop);
    const m = new CafeClient({ daemon: d.addr });
    cleanup.push(() => m.close());
    const rec = await m.connect(identity("dev"));
    await m.setWaitingFor({ kind: "select", title: "x".repeat(500), since: 1 });
    await m.setStatus("busy");
    await waitFor(() => d.daemon.registry.all().find((r) => r.agentId === rec!.agentId)?.status === "busy");
    expect(d.daemon.registry.all().find((r) => r.agentId === rec!.agentId)?.waitingFor).toBeUndefined();
  });

  it("puts the waiting member into a digest even when no Thread changed, once per dialog", async () => {
    const d = await startDaemon("wait3", { mode: "root", timing: { ...FAST, digestIntervalMs: 120 } });
    cleanup.push(d.stop);
    const digests: ChannelDigest[] = [];
    const watch = await barista(d.addr, identity("watch", { observer: true, channels: ["team"] }));
    watch.client.onDigest((x) => digests.push(x));
    cleanup.push(() => watch.client.close());
    const m = new CafeClient({ daemon: d.addr });
    cleanup.push(() => m.close());
    await m.connect(identity("dev", { channels: ["team"] }));
    await m.setWaitingFor({ kind: "confirm", title: "Overwrite?", since: 42 });
    await waitFor(() => digests.some((x) => x.waiting?.some((w) => w.title === "Overwrite?")), 5000);
    const first = digests.find((x) => x.waiting?.length)!;
    expect(first.threads).toEqual([]);
    expect(first.waiting![0]).toMatchObject({ kind: "confirm", since: 42, address: expect.stringContaining("dev") });
    // A steady dialog is not re-sent every interval.
    const count = digests.length;
    await new Promise((r) => setTimeout(r, 500));
    expect(digests.length).toBe(count);
    // An answered dialog is news: the next digest says nobody is waiting any more.
    await m.setWaitingFor(undefined);
    await waitFor(() => digests.length > count && digests.at(-1)!.waiting?.length === 0, 5000);
  });

  it.each([
    ["custom", "exact", false],
    ["ask", "exact", true],
    ["ask", "earlier", false],
    ["ask", "unbound", false],
  ] as const)("cancel preserves a %s prompt (%s) and only omits action for its own OMP ask", async (kind, binding, omit) => {
    const d = await startDaemon("wait4", { mode: "root" });
    cleanup.push(d.stop);
    const m = new CafeClient({ daemon: d.addr });
    cleanup.push(() => m.close());
    m.onOrder((h) => { void h.ack(); keepAlive(h, FAST.heartbeatIntervalMs); });
    await m.connect(identity("dev"));
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const order = await c.ask({ body: "hold", to: "dev" });
    await m.setWaitingFor({ kind, title: "Pick A or B", since: 7, ...(binding === "unbound" ? {} : {
      threadId: order.threadId, orderId: binding === "exact" ? order.orderId : "earlier-order",
    }) });
    await waitFor(() => d.daemon.registry.all().some((r) => r.waitingFor?.since === 7));
    const result = await c.cancel(order.threadId, order.orderId) as { waiting?: Array<{ address: string; title?: string; omitTerminalActionHint?: boolean }> };
    expect(result.waiting).toEqual([{ address: expect.stringContaining("dev"), title: "Pick A or B", since: 7, ...(omit ? { omitTerminalActionHint: true } : {}) }]);
  });

  it.each(["idle", "disconnected"] as const)("HTTP cancel confirms only the same session going idle (%s)", async (outcome) => {
    const d = await startDaemon("cancel-receipt", { mode: "root" });
    cleanup.push(d.stop);
    const m = new CafeClient({ daemon: d.addr });
    cleanup.push(() => m.close());
    const dev = await m.connect(identity("dev", { agent: "omp", mode: "tui" }));
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const order = await c.ask({ body: "hold", to: "dev" });
    await m.setStatus("busy");
    await m.setWaitingFor({ kind: "ask", since: 1, threadId: order.threadId, orderId: order.orderId });
    const seen = new Promise<void>((resolve) => { m.onCancel(() => resolve()); });
    const response = fetch(`http://${d.addr}/api/threads/${order.threadId}/orders/${order.orderId}/cancel`, {
      method: "POST", headers: { "x-cafe-operator-key": readFileSync(join(d.home, "operator.key"), "utf8").trim() },
    });
    await seen;
    expect(d.daemon.thread(order.threadId)?.meta.status).toBe("cancelled");
    if (outcome === "idle") {
      await m.setWaitingFor(undefined);
      await m.setStatus("idle");
    } else m.close();
    const receipt = await response;
    expect(receipt.status).toBe(200);
    const result = await receipt.json() as { recovered?: string[] };
    expect(result.recovered).toEqual(outcome === "idle" ? [dev!.address] : undefined);
  });

  it("closes an exactly bound local wait at its idle deadline while the target still heartbeats", async () => {
    const d = await startDaemon("waiting-idle-deadline", { mode: "root", timing: { ...FAST, deadlineIdleMs: 850 } });
    cleanup.push(d.stop);
    let release!: () => void;
    const active = new Promise<void>((resolve) => { release = resolve; });
    cleanup.push(release);
    const worker = await barista(d.addr, identity("dev"), async (h) => {
      await h.ack();
      await worker.client.setWaitingFor({ kind: "select", since: Date.now(), threadId: h.order.threadId, orderId: h.order.orderId });
      await active;
    });
    cleanup.push(() => worker.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const order = await c.ask({ body: "needs input", to: "dev" });
    const events = await untilClosed(c, order.threadId, order.orderId, 5_000);
    expect(events).toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: "order.failed", reason: "waiting for input in its terminal" }) }));
    expect(events.at(-1)?.event).toMatchObject({ type: "order.closed", status: "failed" });
  });

  it("re-sends the dialog after a daemon restart re-registers the session", async () => {
    const d = await startDaemon("wait5", { mode: "root" });
    cleanup.push(d.stop);
    const m = new CafeClient({ daemon: d.addr, reconnect: true });
    cleanup.push(() => m.close());
    await m.connect(identity("dev"));
    await m.setWaitingFor({ kind: "input", since: 5 });
    await waitFor(() => d.daemon.registry.all().some((r) => r.waitingFor?.since === 5));
    const before = d.daemon.registry.all().find((r) => r.waitingFor?.since === 5)!.registeredAt;
    // Drop the connection from the daemon side; the client reconnects and registers again.
    const peers = [...(d.daemon as any).agents.values()];
    expect(peers.length).toBeGreaterThan(0);
    for (const peer of peers) peer.close();
    await waitFor(() => d.daemon.registry.all().some((r) => r.registeredAt > before && r.status !== "offline"), 10_000);
    await waitFor(() => d.daemon.registry.all().some((r) => r.registeredAt > before && r.waitingFor?.since === 5), 5_000);
  });
});
