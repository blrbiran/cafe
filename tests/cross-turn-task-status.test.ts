import { describe, expect, it } from "vitest";
import type { CafeClient } from "@cafe/protocol/client";
import type { ThreadMeta } from "@cafe/protocol";
import { TeamSpec } from "@cafe/protocol";
import { FAST, SHORT, barista, customer, identity, startDaemon, untilClosed, waitFor, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

/** #219/#220: a follow-up must not erase the delegated work that is still running. */
describe("cross-turn task status", () => {
  it("keeps an earlier turn's open child visible across a follow-up", async () => {
    // The lead's first turn ends when its heartbeat lease expires after a non-final reply: a short one.
    const d = await startDaemon("cross-turn", { mode: "root", timing: { ...FAST, heartbeatIntervalMs: SHORT.heartbeatIntervalMs } });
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
    // #241: after the child finishes, the completed follow-up has no child work of its own and must
    // not inherit the earlier turn's awaiting_report status.
    await waitFor(async () => (await detail()).taskStatus === "done", 5000);
  }, 20_000);

  it("shows whether a front-door Order delegated or finished alone (#176)", async () => {
    const d = await startDaemon("deleg-visible", { mode: "root" });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({
      name: "shop", channel: "shop",
      members: [{ name: "orch", duty: "orchestrator", channels: ["shop"] }, { name: "dev", duty: "developer", channels: ["shop"] }],
    }));
    const detail = async (threadId: string) => (await (await fetch(`http://${d.addr}/api/threads/${threadId}`)).json() as { meta: ThreadMeta }).meta;

    const dev = await barista(d.addr, identity("dev", { team: "shop", teamChannel: "shop", member: "dev", duty: "developer", channels: ["shop"] }), async (h) => { await h.ack(); await h.reply("ok"); });
    cleanup.push(() => dev.client.close());
    let orchClient: typeof dev.client | undefined;
    const orch = await barista(d.addr, identity("orch", { team: "shop", teamChannel: "shop", member: "orch", duty: "orchestrator", channels: ["shop"] }), async (h) => {
      await h.ack();
      if (!(await detail(h.order.threadId)).delegatedChildren) {
        await orchClient!.ask({ body: "do it", to: "dev", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
      }
      await h.reply("done");
    });
    cleanup.push(() => orch.client.close());
    orchClient = orch.client;
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    // A team-channel Order goes to the front door; that front door delegates, so it reads "delegated".
    const delegated = await c.ask({ body: "split this up", channel: "shop" });
    await untilClosed(c, delegated.threadId, delegated.orderId);
    await waitFor(async () => (await detail(delegated.threadId)).delegationTarget === "delegated", 5000);
    const dm = await detail(delegated.threadId);
    expect(dm.delegatedChildren).toBe(1);
    expect(dm.delegationTarget).toBe("delegated");

    // A non-front-door Thread is not labelled — delegation visibility is a front-door concept only.
    const direct = await c.ask({ body: "just do it", to: "dev", channel: "shop" });
    await untilClosed(c, direct.threadId, direct.orderId);
    expect((await detail(direct.threadId)).delegationTarget).toBeUndefined();

    // #176: "is this the front door" is a roster fact, not a phrase in the routing reason. An Order
    // addressed to the orchestrator by name (reason "explicit") is still a front-door Order.
    const byName = await c.ask({ body: "split this one too", to: "orch", channel: "shop" });
    await untilClosed(c, byName.threadId, byName.orderId);
    expect((await detail(byName.threadId)).reason ?? "").not.toContain("front door");
    await waitFor(async () => (await detail(byName.threadId)).delegationTarget === "delegated", 5000);
  }, 20_000);
});
