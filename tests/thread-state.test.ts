import type { ThreadEnvelope, ThreadEventBody } from "@cafe/protocol";
import { expect, it, vi } from "vitest";
import { envelope, order as makeOrder } from "./fixtures/envelopes.ts";
import { startDaemon } from "./helpers.ts";

it("updates the shared Thread projection in place, keeping lease activity and turn outcomes separate", async () => {
  const d = await startDaemon("kernel-state", { mode: "root" });
  try {
    const { daemon } = d;
    const order = makeOrder({
      threadId: "thread", orderId: "first", createdAt: 1, from: { id: "cli:owner", host: "kernel-state", address: "cli@kernel-state" }, body: "first question",
    });
    const env = (at: number, event: ThreadEventBody, orderId = order.orderId): ThreadEnvelope =>
      envelope(event, { eventId: `e${at}`, threadId: order.threadId, orderId, host: order.from.host, at });
    const update = (e: ThreadEnvelope) => daemon["updateMeta"](e);
    const first = update(env(1, { type: "order.created", order }))!;
    expect(daemon["knownOrders"].get(order.orderId)).toBe(order);
    expect(update(env(2, { type: "order.routed", decision: { targets: ["worker"], candidates: [], mode: "unicast", router: "rules", reason: "fixture" } }))).toBe(first);
    update(env(3, { type: "order.acked", agentId: "worker" }));
    const evict = daemon["evictCaches"].bind(daemon);
    const beforeEviction: number[] = [];
    const probe = vi.spyOn(daemon as unknown as { evictCaches(): void }, "evictCaches").mockImplementation(() => {
      beforeEviction.push(first.lastActivityAt!);
      evict();
    });
    update(env(4, { type: "order.heartbeat", agentId: "worker" }));
    probe.mockRestore();
    // Round 97 (#319 v13 §3.2): a heartbeat is a lease, not state — the row keeps the last content
    // activity (no fold, no cache pass, nothing to flush); only the outbound view shows the live time.
    expect(beforeEviction).toEqual([]);
    expect(first).toMatchObject({ contentActivityAt: 3, lastActivityAt: 3, status: "working", targetStates: [{ agentId: "worker", state: "acked" }] });
    expect(daemon.threadView(first, "list").lastActivityAt).toBe(4);

    update(env(5, { type: "order.replied", agentId: "worker", text: "answer", final: true }));
    update(env(6, { type: "order.closed", status: "done" }));
    expect(first).toMatchObject({ closedAt: 6, finalReplyAt: 5, status: "done", replies: [{ text: "answer" }] });
    const next = { ...order, orderId: "next", createdAt: 7, turn: 2, body: "follow-up" };
    expect(update(env(7, { type: "order.created", order: next }, next.orderId))).toBe(first);
    update(env(8, { type: "order.reported", agentId: "worker", text: "late report" }));
    expect(first).toMatchObject({ orderId: next.orderId, summary: "first question", summaryTurn: 1, turns: 2, status: "routing", replies: [], lastActivityAt: 8, contentActivityAt: 8 });
    expect(first.finalReplyAt).toBeUndefined();
    expect(first.finalReport).toBeUndefined();
    expect(daemon["knownOrders"].get(next.orderId)).toBe(next);
  } finally {
    await d.stop();
  }
});
