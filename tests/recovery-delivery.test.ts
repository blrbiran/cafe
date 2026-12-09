import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { CafeClient } from "@cafe/protocol/client";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import { FAST, SHORT, identity, startDaemon, waitFor, useCleanup } from "./helpers.ts";
import { restartableRoot } from "./harness/pair.ts";

/**
 * Round 102 (#319, docs/superpowers/specs/2026-12-09-cafe-recovery-delivery-design.md): after a
 * restart, a target that was never handed off is dispatched when its route appears — not after an
 * ack lease. "Never handed off" is modelled by suppressing `deliver` before the restart: the
 * assignment is committed (it rides on the creation, v14 L9) but nothing reached the Agent.
 */

const cleanup = useCleanup();

type Internals = {
  deliver: (...args: unknown[]) => void;
  tracking: Map<string, { timers: Map<string, unknown>; state: { targets: Map<string, string>; sent: ReadonlySet<string> } }>;
  awaitingRoute: Map<string, Set<unknown>>;
};
const internals = (d: { daemon: unknown }) => d.daemon as Internals;

/** Commit an Order to `worker` whose hand-off never happens (as if the daemon died right after the commit). */
async function undelivered(d: Awaited<ReturnType<Awaited<ReturnType<typeof restartableRoot>>["current"]>>, to: string, owner = "c".repeat(64)) {
  const lost = vi.spyOn(internals(d), "deliver").mockImplementation(() => {});
  try {
    const res = await d.daemon.createOrder({ kind: "order", body: "after the restart", to }, undefined, owner);
    expect(d.daemon.thread(res.threadId)?.meta.status).toBe("delivering");
    return res;
  } finally {
    lost.mockRestore();
  }
}

describe("recovery delivery (Round 102)", () => {
  it("hands a never-sent Order to its reconnecting worker without waiting for a lease (I1)", async () => {
    const root = await restartableRoot({ host: "rd-reconnect", timing: FAST });
    cleanup.push(root.close);
    const worker = new CafeClient({ daemon: root.addr, reconnect: true });
    cleanup.push(() => worker.close());
    const received: string[] = [];
    worker.onOrder((h) => { received.push(h.order.orderId); void h.ack().then(() => h.reply("done")).catch(() => {}); });
    await worker.connect(identity("worker"));
    const res = await undelivered(root.current(), "worker");
    expect(received).toEqual([]);
    await root.restart();
    const restored = root.current();
    await waitFor(() => restored.daemon.thread(res.threadId)?.meta.status === "done", FAST.ackTimeoutMs / 2);
    expect(received).toEqual([res.orderId]);
    expect(restored.daemon.thread(res.threadId, { limit: 100 })!.events.some((e) => e.event.type === "order.failed")).toBe(false);
  });

  it("a fresh durable client (new process, same identity) queues and acks the recovered Order on a Root (I2)", async () => {
    const root = await restartableRoot({ host: "rd-durable", timing: FAST });
    cleanup.push(root.close);
    const resumeFile = join(root.home, "worker-identity.json");
    const first = new CafeClient({ daemon: root.addr, resumeStore: managedAgentResumeStore(resumeFile)! });
    first.onOrder(() => {});
    const record = await first.connect(identity("worker"));
    const res = await undelivered(root.current(), "worker");
    first.close();
    await root.restart();
    const restored = root.current();
    // Parked: no lease, no polling timer, one wait-table entry (I9).
    const t = internals(restored).tracking.get(res.orderId)!;
    expect(t.state.targets.get(record!.agentId)).toBe("pending");
    expect(t.timers.size).toBe(0);
    expect(internals(restored).awaitingRoute.get(record!.agentId)?.size).toBe(1);
    const second = new CafeClient({ daemon: root.addr, resumeStore: managedAgentResumeStore(resumeFile)! });
    cleanup.push(() => second.close());
    const received: string[] = [];
    second.onOrder((h) => { received.push(h.order.orderId); void h.ack().then(() => h.reply("done")).catch(() => {}); });
    const again = await second.connect(identity("worker"));
    expect(again!.agentId).toBe(record!.agentId);
    await waitFor(() => restored.daemon.thread(res.threadId)?.meta.status === "done", FAST.ackTimeoutMs / 2);
    expect(received).toEqual([res.orderId]);
    expect(internals(restored).awaitingRoute.has(record!.agentId)).toBe(false);
  });

  it("does not redeliver a target whose delivery is already in the journal (I5/I6)", async () => {
    const root = await restartableRoot({ host: "rd-sent", timing: FAST });
    cleanup.push(root.close);
    const worker = new CafeClient({ daemon: root.addr, reconnect: true });
    cleanup.push(() => worker.close());
    const received: string[] = [];
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    worker.onOrder((h) => {
      received.push(h.order.orderId);
      // Acks only after the restart: the target is sent but still pending when the daemon stops.
      void released.then(() => h.ack()).then(() => h.reply("done")).catch(() => {});
    });
    const record = await worker.connect(identity("worker"));
    const res = await root.current().daemon.createOrder({ kind: "order", body: "once", to: "worker" }, undefined, "d".repeat(64));
    await waitFor(() => received.length === 1);
    await root.restart();
    const restored = root.current();
    expect(internals(restored).tracking.get(res.orderId)!.state.sent.has(record!.agentId)).toBe(true);
    await waitFor(() => restored.daemon.registry.get(record!.agentId)?.status !== undefined && worker.connected);
    release();
    await waitFor(() => restored.daemon.thread(res.threadId)?.meta.status === "done");
    expect(received).toEqual([res.orderId]);
  });

  it("closing a parked Order removes it from the wait table and never dispatches it (I8)", async () => {
    const root = await restartableRoot({ host: "rd-cancel", timing: FAST });
    cleanup.push(root.close);
    const resumeFile = join(root.home, "worker-identity.json");
    const first = new CafeClient({ daemon: root.addr, resumeStore: managedAgentResumeStore(resumeFile)! });
    first.onOrder(() => {});
    const record = await first.connect(identity("worker"));
    const owner = "e".repeat(64);
    const res = await undelivered(root.current(), "worker", owner);
    first.close();
    await root.restart();
    const restored = root.current();
    expect(internals(restored).awaitingRoute.get(record!.agentId)?.size).toBe(1);
    await restored.daemon.cancel(res.threadId, res.orderId, { ownerKey: owner });
    await waitFor(() => restored.daemon.thread(res.threadId)?.meta.status === "cancelled");
    expect(internals(restored).awaitingRoute.has(record!.agentId)).toBe(false);
    const second = new CafeClient({ daemon: root.addr, resumeStore: managedAgentResumeStore(resumeFile)! });
    cleanup.push(() => second.close());
    const received: string[] = [];
    second.onOrder((h) => { received.push(h.order.orderId); });
    await second.connect(identity("worker"));
    await new Promise((r) => setTimeout(r, 300));
    expect(received).toEqual([]);
  });

  it("a restarted Root hands a never-sent Order to a worker on a child once the child is back (I12)", async () => {
    const root = await restartableRoot({ host: "rd-root", timing: FAST });
    cleanup.push(root.close);
    const child = await startDaemon("rd-child", { timing: FAST, config: { root: root.addr } });
    cleanup.push(child.stop);
    const worker = new CafeClient({ daemon: child.addr });
    cleanup.push(() => worker.close());
    const received: string[] = [];
    worker.onOrder((h) => { received.push(h.order.orderId); void h.ack().then(() => h.reply("done")).catch(() => {}); });
    const record = await worker.connect(identity("worker"));
    await waitFor(() => root.current().daemon.registry.get(record!.agentId)?.status === "idle");
    const res = await undelivered(root.current(), "worker@rd-child");
    await root.restart();
    const restored = root.current();
    // Nothing is sent before the child has re-synced its Agents; then it is sent at once.
    await waitFor(() => restored.daemon.thread(res.threadId)?.meta.status === "done", FAST.ackTimeoutMs / 2 + 5_000);
    expect(received).toEqual([res.orderId]);
    expect(restored.daemon.thread(res.threadId, { limit: 100 })!.events.some((e) => e.event.type === "order.failed")).toBe(false);
  });

  it("a never-sent target that does not come back yields to a fallback candidate after one reconnect window (I13)", async () => {
    // The reconnect window is the ack lease: this test checks that it expires, so the short timers.
    const root = await restartableRoot({ host: "rd-fallback", timing: { ...FAST, ackTimeoutMs: SHORT.ackTimeoutMs * 3 } });
    cleanup.push(root.close);
    const replies = new Map<string, string[]>();
    const join = async (name: string, reconnect: boolean, description: string) => {
      const c = new CafeClient({ daemon: root.addr, reconnect });
      cleanup.push(() => c.close());
      const got: string[] = [];
      replies.set(name, got);
      c.onOrder((h) => { got.push(h.order.orderId); void h.ack().then(() => h.reply(`${name} done`)).catch(() => {}); });
      const rec = await c.connect(identity(name, { description }));
      return { c, rec: rec! };
    };
    // Both match the body, so the rules router picks one unicast target and keeps the other as candidate.
    const a = await join("alpha", false, "parser parser expert");
    const b = await join("beta", true, "parser");
    const d = root.current();
    const lost = vi.spyOn(internals(d), "deliver").mockImplementation(() => {});
    let res: Awaited<ReturnType<typeof d.daemon.createOrder>>;
    try {
      res = await d.daemon.createOrder({ kind: "order", body: "parser bug" }, undefined, "f".repeat(64));
    } finally {
      lost.mockRestore();
    }
    const targets = d.daemon.thread(res.threadId)!.meta.targets;
    expect(targets.length).toBe(1);
    // Whichever the router picked first never comes back; the other one is the candidate.
    const primary = targets[0] === a.rec.agentId ? a : b;
    const backup = primary === a ? b : a;
    primary.c.close();
    await root.restart();
    const restored = root.current();
    if (!backup.c.connected) await waitFor(() => backup.c.connected, 5_000);
    await waitFor(() => restored.daemon.thread(res.threadId)?.meta.status === "done", 10_000);
    const events = restored.daemon.thread(res.threadId, { limit: 100 })!.events;
    expect(events).toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: "order.failed", agentId: primary.rec.agentId, reason: "recipient unavailable after restart" }) }));
  });

  it("the recipient Host does not hand the same assignment to a non-durable Agent twice (I7)", async () => {
    const root = await restartableRoot({ host: "rd-dedupe", timing: FAST });
    cleanup.push(root.close);
    const worker = new CafeClient({ daemon: root.addr });
    cleanup.push(() => worker.close());
    const received: string[] = [];
    worker.onOrder((h) => { received.push(h.order.orderId); });
    const record = await worker.connect(identity("worker"));
    const d = root.current();
    const res = await d.daemon.createOrder({ kind: "order", body: "once only", to: "worker" }, undefined, "a".repeat(64));
    await waitFor(() => received.length === 1);
    const t = (d.daemon as unknown as { tracking: Map<string, { order: unknown; assignments: Map<string, unknown> }> }).tracking.get(res.orderId)!;
    // A repeated hand-off of the same assignment (as after an owner restart that had not seen our delivery).
    (d.daemon as unknown as { deliverLocal: (o: unknown, a: string, p: unknown) => void }).deliverLocal(t.order, record!.agentId, t.assignments.get(record!.agentId));
    await new Promise((r) => setTimeout(r, 200));
    expect(received).toEqual([res.orderId]);
  });
});
