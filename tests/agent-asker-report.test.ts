import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { CafeClient, type OrderHandle } from "@cafe/protocol/client";
import { teamResumeStore } from "../packages/pi-extension/src/index.ts";
import { barista, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

// v4-22 (r48 live run B): the monitor (an Agent) asked the front door; the front door delegated,
// closed, and then could not report — `order/report` accepted only a person's Order.
describe("a report reaches an Agent that asked (v4-22)", () => {
  it("accepts a recipient's report on a closed Agent Order and returns it on resume", async () => {
    const cafeHome = mkdtempSync(join(tmpdir(), "cafe-v422-"));
    const saved = process.env.CAFE_HOME;
    process.env.CAFE_HOME = cafeHome;
    cleanup.push(() => { process.env.CAFE_HOME = saved; rmSync(cafeHome, { recursive: true, force: true }); });
    const d = await startDaemon("v422", { mode: "root" });
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [
      { name: "orch", duty: "orchestrator", channels: ["lab"] },
      { name: "dev", duty: "developer", channels: ["lab"] },
    ] }));
    const member = (name: string, duty: string) => identity(name, { team: "lab", teamChannel: "lab", member: name, duty, channels: ["lab"], mode: "headless" });
    const held: OrderHandle[] = [];
    const orch = new CafeClient({ daemon: d.addr, resumeStore: teamResumeStore(member("orch", "orchestrator")) });
    cleanup.push(() => orch.close());
    orch.onOrder((h) => void h.ack().then(() => {
      h.markDispatched?.();
      if (h.order.body.includes("hold this one")) { held.push(h); return; }
      return h.reply("delegated; I will report", true);
    }).catch(() => {}));
    await orch.connect(member("orch", "orchestrator"));
    const dev = new CafeClient({ daemon: d.addr, resumeStore: teamResumeStore(member("dev", "developer")) });
    cleanup.push(() => dev.close());
    dev.onOrder(() => {});
    await dev.connect(member("dev", "developer"));
    const mon = await barista(d.addr, identity("mon"));
    cleanup.push(() => mon.client.close());

    const asked = await mon.client.ask({ body: "check the failed run", to: "orch", channel: "lab" });
    await untilClosed(mon.client, asked.threadId, asked.orderId);

    // A non-recipient may not report on it.
    await expect(dev.report({ threadId: asked.threadId, orderId: asked.orderId, text: "not mine" })).rejects.toMatchObject({ code: "not_a_target" });
    // The recipient may, once the Order closed.
    await orch.report({ threadId: asked.threadId, orderId: asked.orderId, text: "rev says OK to merge" });
    await waitFor(() => d.daemon.thread(asked.threadId)?.meta.reportedOrderId === asked.orderId, 5000);
    // The asker can catch up on it after a reconnect.
    const resumed = await mon.client.resumeOrderResults(asked.threadId, asked.orderId);
    const report = resumed.find((e) => e.event.type === "order.reported");
    expect(report?.event).toMatchObject({ type: "order.reported", text: "rev says OK to merge" });

    // Still open: reply to the Order instead.
    const open = await mon.client.ask({ body: "hold this one", to: "orch", channel: "lab" });
    await waitFor(() => held.length === 1, 5000);
    await expect(orch.report({ threadId: open.threadId, orderId: open.orderId, text: "early" })).rejects.toMatchObject({ code: "order_open" });
    await held[0]!.reply("done", true);
  });

  // v4-22 rev.3 (r49 run C): the close says the delegated work goes on, and an Agent-asked task waits
  // for the report like a person's.
  it("marks the close with linkedOpen and projects awaiting_report for an Agent asker", async () => {
    const d = await startDaemon("v422c", { mode: "root" });
    cleanup.push(d.stop);
    const devHeld: OrderHandle[] = [];
    const dev = await barista(d.addr, identity("dev"), async (h) => { await h.ack(); devHeld.push(h); });
    cleanup.push(() => dev.client.close());
    let orch!: Awaited<ReturnType<typeof barista>>;
    orch = await barista(d.addr, identity("orch"), async (h) => {
      await h.ack();
      await orch.client.ask({ body: "run the tests", to: "dev", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
      await h.reply("delegated to dev; I will report", true);
    });
    cleanup.push(() => orch.client.close());
    const mon = await barista(d.addr, identity("mon"));
    cleanup.push(() => mon.client.close());

    const asked = await mon.client.ask({ body: "have dev run the tests", to: "orch" });
    await untilClosed(mon.client, asked.threadId, asked.orderId);
    const closed = d.daemon.thread(asked.threadId)!.events.find((e) => e.orderId === asked.orderId && e.event.type === "order.closed");
    expect(closed?.event).toMatchObject({ type: "order.closed", status: "done", linkedOpen: 1 });
    expect((await d.daemon.projectTaskMeta(d.daemon.thread(asked.threadId)!.meta)).taskStatus).toBe("working");

    await waitFor(() => devHeld.length === 1, 5000);
    await devHeld[0]!.reply("15/15 pass", true);
    await waitFor(async () => (await d.daemon.projectTaskMeta(d.daemon.thread(asked.threadId)!.meta)).taskStatus === "awaiting_report", 5000);
    await orch.client.report({ threadId: asked.threadId, orderId: asked.orderId, text: "dev: 15/15 pass" });
    await waitFor(async () => (await d.daemon.projectTaskMeta(d.daemon.thread(asked.threadId)!.meta)).taskStatus === "done", 5000);
  });
});
