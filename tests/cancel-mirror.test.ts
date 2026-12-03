import { afterEach, describe, expect, it } from "vitest";
import { startDaemon } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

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
});
