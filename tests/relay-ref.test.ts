import { describe, expect, it } from "vitest";
import { barista, customer, identity, untilClosed, waitFor, useCleanup } from "./helpers.ts";
import { rootChild } from "./harness/pair.ts";
import { RelayRefFrame } from "@cafe/protocol";

/**
 * #319 v18 §3.F (protocol 7): a Root-mediated relay names the creation/assignment rows the receiving
 * Host already has through the log, and one frame carries every target on that Host. Direct links
 * (Root offline) keep the full `order/relay` frame — they have no log; `direct-links.test.ts` is
 * their guard.
 */
const cleanup = useCleanup();

describe("relay by reference (protocol 7)", () => {
  it("sends one relay-ref frame per Host and carries no copy of the Order", async () => {
    const pair = await rootChild();
    cleanup.push(pair.close);
    const root = pair.root;
    const child = pair.child;
    let received = 0;
    const behave = async (h: import("@cafe/protocol/client").OrderHandle) => { received++; await h.ack(); await h.reply("answer"); };
    const a = await barista(child.addr, identity("alpha", { description: "answers alpha questions" }), behave);
    const b = await barista(child.addr, identity("beta", { description: "answers beta questions" }), behave);
    cleanup.push(() => a.client.close());
    cleanup.push(() => b.client.close());
    const c = await customer(child.addr);
    cleanup.push(() => c.close());

    const frames: RelayRefFrame[] = [];
    const full: unknown[] = [];
    const peer = [...(root.daemon as unknown as { children: Map<string, { notify(method: string, params: unknown): void }> }).children.values()][0]!;
    const notify = peer.notify.bind(peer);
    peer.notify = (method: string, params: unknown) => {
      if (method === "order/relay-ref") frames.push(params as RelayRefFrame);
      if (method === "order/relay") full.push(params);
      return notify(method, params);
    };

    const asked = await c.ask({ body: "a broadcast question", broadcast: true, collect: "all" });
    await untilClosed(c, asked.threadId, asked.orderId);
    await waitFor(() => frames.reduce((n, f) => n + f.items.length, 0) === 2, 5_000);

    // One frame for the one receiving Host, two targets in it.
    expect(frames).toHaveLength(1);
    expect(new Set(frames[0]!.items.map((i) => i.agentId)).size).toBe(2);
    // The canonical body is not repeated: the receiver rebuilds it from the creation row.
    for (const item of frames[0]!.items) {
      expect(item.body).toBeUndefined();
      expect(item.orderCreatedEventId).toMatch(/[a-z0-9]/i);
      expect(item.assignmentEventId).toMatch(/[a-z0-9]/i);
    }
    // Nothing on this path used the full frame.
    expect(full).toHaveLength(0);
    // And both got the work.
    expect(received).toBe(2);
  });

  it("rejects a malformed frame at the protocol boundary", () => {
    expect(RelayRefFrame.safeParse({ items: [] }).success).toBe(false);
    expect(RelayRefFrame.safeParse({ items: [{ threadId: "t" }] }).success).toBe(false);
    const one = { threadId: "t", orderId: "o", agentId: "a", assignmentId: "s", targetHostId: "h", orderCreatedEventId: "c", assignmentEventId: "e", ownerHostId: "h" };
    expect(RelayRefFrame.safeParse({ items: [one] }).success).toBe(true);
    // A frame is one Host's dispatch batch; a peer cannot make the receiver walk an unbounded list.
    expect(RelayRefFrame.safeParse({ items: Array.from({ length: 1001 }, (_, i) => ({ ...one, assignmentId: `s${i}` })) }).success).toBe(false);
  });
});