import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { isQueued } from "@cafe/protocol";
import { Peer } from "@cafe/protocol/peer";
import { tempDir, untilClosed, waitFor } from "./helpers.ts";
import { asCustom, orders, usePiExtensionFixture } from "./harness/pi-extension.ts";

let dir: string;
const { cleanup, setup, runTurn } = usePiExtensionFixture((cwd) => { dir = cwd; });

it.each(["online hard cap", "explicit deadline learned on reconnect", "settlement before missed notification"] as const)("fences only the expired managed execution: %s", async (scenario) => {
  process.env.CAFE_HEADLESS = "1";
  process.env.CAFE_AGENT_RESUME_FILE = join(tempDir(cleanup), "agent.json");
  // The managed extension adds a termination listener; the test never signals this process.
  cleanup.push(() => { delete process.env.CAFE_HEADLESS; delete process.env.CAFE_AGENT_RESUME_FILE; });
  const catchUp = scenario !== "online hard cap";
  const { root, c, pi } = await setup(undefined, { deadlineIdleMs: 60_000, deadlineHardMs: catchUp ? 60_000 : 900 });
  const member = root.daemon.registry.all().find((r) => r.name === "widgets")!;
  const members = (root.daemon as unknown as { agents: Map<string, Peer> }).agents;
  const initial = members.get(member.agentId)!;
  const notify = Peer.prototype.notify;
  let firstId: string | undefined;
  const hide = vi.spyOn(Peer.prototype, "notify").mockImplementation(function (this: Peer, method, params, wire) {
    const value = params as { orderId?: string } | undefined;
    if (catchUp && this === initial && method === "order/expired" && value?.orderId === firstId) return;
    return notify.call(this, method, params, wire);
  });
  try {
    const active = await c.ask({ body: "old execution", to: "widgets", ...(catchUp ? { deadlineMs: 900 } : {}) });
    firstId = active.orderId;
    await waitFor(() => orders(pi).length === 1);
    pi.setIdle(false);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    const after = await c.ask({ body: "next execution", to: "widgets" });
    await waitFor(() => isQueued(root.daemon.thread(after.threadId)!.meta));
    const events = await untilClosed(c, active.threadId, active.orderId);
    expect(events.map((e) => e.event)).toContainEqual(expect.objectContaining({ type: "order.failed", reason: catchUp ? "deadline" : "deadline_hard" }));
    const missed = scenario === "settlement before missed notification";
    if (missed) {
      pi.setIdle(true);
      await runTurn(pi, "do not submit this expired answer");
      expect((await root.daemon.orderResult(active.threadId, active.orderId))?.replies).toEqual([]);
    } else {
      if (catchUp) {
        expect(pi.aborts()).toBe(0);
        initial.close();
        await waitFor(() => !!members.get(member.agentId) && members.get(member.agentId) !== initial);
      }
      await waitFor(() => pi.aborts() === 1, 2_500);
      expect(orders(pi)).toHaveLength(1);
      expect(isQueued(root.daemon.thread(after.threadId)!.meta)).toBe(true);
      pi.setIdle(true);
      await pi.fire("agent_settled", { type: "agent_settled", aborted: true }, dir);
    }
    await waitFor(() => orders(pi).length === 2);
    expect(orders(pi)[1]!.message.details.order.orderId).toBe(after.orderId);
    await runTurn(pi, "finished next");
    expect((await untilClosed(c, after.threadId, after.orderId)).at(-1)?.event).toMatchObject({ type: "order.closed", status: "done" });
    expect(pi.aborts()).toBe(missed ? 0 : 1);
  } finally { hide.mockRestore(); }
}, 15_000);
