import { afterEach, describe, expect, it } from "vitest";
import type { CafeClient } from "@cafe/protocol/client";
import type { ThreadMeta } from "@cafe/protocol";
import { barista, customer, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

/** #219/#220: a follow-up must not erase the delegated work that is still running. */
describe("cross-turn task status", () => {
  it("keeps an earlier turn's open child visible across a follow-up", async () => {
    const d = await startDaemon("cross-turn", { mode: "root" });
    cleanup.push(d.stop);
    let releaseDev!: () => void;
    const barrier = new Promise<void>((resolve) => { releaseDev = resolve; });
    let child: { orderId: string; threadId: string } | undefined;
    let leadClient: CafeClient | undefined;
    let turn = 0;

    const dev = await barista(d.addr, identity("dev"), async (h) => {
      await h.ack();
      await barrier;
      await h.reply("parser done");
    });
    cleanup.push(() => dev.client.close());
    const lead = await barista(d.addr, identity("lead"), async (h) => {
      await h.ack();
      if (turn++ === 0) {
        child = await leadClient!.ask({ body: "check parsing", to: "dev", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
        await h.reply("delegated", false);
        return;
      }
      await h.reply("no change");
    });
    cleanup.push(() => lead.client.close());
    leadClient = lead.client;
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const parent = await c.ask({ body: "verify the release", to: "lead" });
    await untilClosed(c, parent.threadId, parent.orderId);
    await waitFor(() => child !== undefined);
    const detail = async () => (await (await fetch(`http://${d.addr}/api/threads/${parent.threadId}`)).json() as { meta: ThreadMeta }).meta;
    await waitFor(async () => (await detail()).taskStatus === "working");

    const followup = await c.ask({ body: "any progress?", threadId: parent.threadId });
    await untilClosed(c, followup.threadId, followup.orderId);

    // The latest turn has no child of its own; the earlier delegated child is still running.
    await waitFor(async () => (await detail()).taskStatus === "working");
    const list = await (await fetch(`http://${d.addr}/api/threads`)).json() as ThreadMeta[];
    expect(list.find((meta) => meta.threadId === parent.threadId)?.taskStatus).toBe("working");
    const snapshot = await (await fetch(`http://${d.addr}/api/snapshot`)).json() as { threads: ThreadMeta[] };
    expect(snapshot.threads.find((meta) => meta.threadId === parent.threadId)?.taskStatus).toBe("working");

    const exact = async (orderId: string) => (await (await fetch(`http://${d.addr}/api/threads/${parent.threadId}/result?orderId=${orderId}`)).json() as { taskStatus?: string }).taskStatus;
    expect(await exact(followup.orderId)).toBeUndefined();
    expect(await exact(parent.orderId)).toBe("working");

    releaseDev();
    // #219: after the child finishes, the follow-up has answered a question but written no report,
    // so the task stays visible as awaiting_report instead of disappearing.
    await waitFor(async () => (await detail()).taskStatus === "awaiting_report", 5000);
  }, 20_000);
});
