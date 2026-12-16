import { describe, expect, it } from "vitest";
import { startDaemon, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

// #154 step 1: cancelling a mirrored Thread (its Order is owned by another Host) said "that Order is
// no longer open on this Host" — which reads as "already finished". It is still open, just elsewhere.
describe("cancel on a mirror (#154)", () => {
  it("names the owning Host instead of calling an open Order closed", async () => {
    const d = await startDaemon("mirror-cancel", { mode: "root" });
    cleanup.push(d.stop);
    d.daemon.store.putThread({
      threadId: "MIRROR1", orderId: "MO1", kind: "order",
      from: { id: "cli:x", address: "cli@far-away", host: "far-away" },
      targets: [], status: "working", summary: "mirrored", summaryTurn: 1, createdAt: Date.now(), lastActivityAt: Date.now(),
      file: "/nonexistent/MIRROR1.jsonl", turns: 1, replies: [], declines: [],
    } as never);
    let error: { code?: string; message?: string } | undefined;
    try {
      await d.daemon.cancel("MIRROR1", "MO1", { loopback: true });
    } catch (err) {
      error = err as { code?: string; message?: string };
    }
    expect(error?.code).toBe("owned_elsewhere");
    expect(error?.message).toContain("far-away");
    expect(error?.message).not.toContain("no longer open");
  });

  it("does not name the first sender when a legacy copy has a contradictory creation", async () => {
    const d = await startDaemon("conflicting-mirror", { mode: "root" });
    cleanup.push(d.stop);
    const { store } = d.daemon;
    const at = Date.now();
    const file = store.threadFile("MIRROR2", at);
    const from = { id: "cli:x", address: "cli@far-away", host: "far-away" };
    store.putThread({ threadId: "MIRROR2", orderId: "MO2", kind: "order", from, targets: [], status: "working",
      summary: "copied", summaryTurn: 1, createdAt: at, file, turns: 1, replies: [], declines: [] });
    store.ensureLogOpen();
    store.appendEvent(file, { eventId: "conflicting-creation", at, host: from.host, threadId: "MIRROR2", orderId: "MO2",
      event: { type: "order.created", order: { threadId: "MIRROR2", orderId: "different", kind: "order", from,
        createdAt: at, body: "conflicting", turn: 1, depth: 0, history: [], chain: [] } } });
    await expect(d.daemon.cancel("MIRROR2", "MO2", { loopback: true })).rejects.toMatchObject({ code: "stale_order" });
  });
});
