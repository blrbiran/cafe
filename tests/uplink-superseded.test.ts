import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { Methods } from "@cafe/protocol";
import { startDaemon, waitFor } from "./helpers.ts";

/**
 * Round 92: `setRoot` closed the old uplink *socket* but left its Peer open, so a frame that arrived
 * during the WebSocket close handshake was still dispatched. Under load the old Root's `thread/event`
 * for a child Thread reached a Host that had already left it (the team-sessions "disconnect before
 * closure" flake: expected 'working', got 'done'). A superseded uplink must not dispatch anything.
 */
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("superseded uplink", () => {
  it("drops frames that arrive on the old Root socket after setRoot", async () => {
    const root = await startDaemon("sup-root", { mode: "root" });
    cleanup.push(root.stop);
    const child = await startDaemon("sup-child", { config: { root: root.addr } });
    cleanup.push(child.stop);
    await waitFor(() => child.daemon.rootOnline);
    const old = (child.daemon as unknown as { uplinkSocket: WebSocket }).uplinkSocket;
    const record = vi.spyOn(child.daemon as unknown as { recordEvent: (...args: unknown[]) => unknown }, "recordEvent");
    child.daemon.setRoot("127.0.0.1:1");
    expect(child.daemon.rootOnline).toBe(false);
    // The close handshake has not completed: a frame the old Root sent is still delivered by `ws`.
    const env = { eventId: "late-1", threadId: "t-late", orderId: "o-late", host: "sup-root", at: Date.now(), event: { type: "order.closed", status: "done" } };
    old.emit("message", Buffer.from(JSON.stringify({ method: Methods.threadEvent, params: env })));
    await new Promise((r) => setImmediate(r));
    expect(record).not.toHaveBeenCalled();
  });
});
