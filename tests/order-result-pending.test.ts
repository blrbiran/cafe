import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { runCafe } from "./cli-runner.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { restartableRoot } from "./harness/pair.ts";
import { TeamSpec } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { teamResumeStore } from "../packages/pi-extension/src/cafe.ts";
import { customer, identity, startDaemon, untilClosed, waitFor, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

/**
 * Round 120 (#304): a member can declare that this run has no result yet. The Order still closes
 * `done`; the exact result reads `awaiting_report`, and the authenticated late report clears it.
 * Never inferred from the reply text.
 */
describe("explicit result-pending marker (#304)", () => {
  async function setup(name: string, tls = false, existing?: Awaited<ReturnType<typeof startDaemon>>) {
    const cafeHome = mkdtempSync(join(tmpdir(), `cafe-${name}-`));
    const saved = process.env.CAFE_HOME;
    process.env.CAFE_HOME = cafeHome;
    cleanup.push(() => {
      process.env.CAFE_HOME = saved;
      rmSync(cafeHome, { recursive: true, force: true });
    });
    const d = existing ?? await startDaemon(name, { mode: "root", ...(tls ? { config: { security: { mode: "tls", tls: { port: 0 } } } } : {}) });
    if (!existing) cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "orchestrator", channels: ["lab"] }] }));
    const me = identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "orchestrator", channels: ["lab"], mode: "headless" });
    const dev = new CafeClient({ daemon: d.addr, resumeStore: teamResumeStore(me) });
    cleanup.push(() => dev.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    return { d, dev, c, me };
  }

  it.each([false, true])("keeps the Order done but the result waiting until the producer reports (TLS %s)", async (tls) => {
    const { d, dev, c, me } = await setup("r120-pending", tls);
    dev.onOrder((h) => void h.ack().then(() => {
      h.markDispatched?.();
      return dev.defer({ threadId: h.order.threadId, orderId: h.order.orderId, text: "deploy started; I will report when it finishes" });
    }).catch(() => {}));
    await dev.connect(me);
    const order = await c.ask({ body: "ship it", channel: "lab" });
    await untilClosed(c, order.threadId, order.orderId);

    const url = `http://${d.addr}/api/threads/${order.threadId}/result?orderId=${order.orderId}`;
    await expect(dev.defer({ threadId: order.threadId, orderId: order.orderId, text: "deploy started; I will report when it finishes" })).resolves.toBeUndefined();
    await expect(dev.defer({ threadId: order.threadId, orderId: order.orderId, text: "different declaration" })).rejects.toMatchObject({ code: "defer_conflict" });
    const stored = d.daemon.thread(order.threadId)!;
    expect(d.daemon.store.readOrderEvents(stored.meta.file, order.orderId).filter(({ event }) => event.type === "order.replied")).toHaveLength(1);
    const pending = await (await fetch(url)).json() as { status: string; taskStatus?: string; resultPending?: boolean };
    // Settlement is unchanged: the Order is done.
    expect(pending.status).toBe("done");
    // But the result is not presented as finished.
    expect(pending.resultPending).toBe(true);
    expect(pending.taskStatus).toBe("awaiting_report");
    // The persisted row carries it too, so list/detail views do not have to re-read the journal.
    expect(d.daemon.thread(order.threadId)?.meta.resultPending).toBe(true);

    await dev.report({ threadId: order.threadId, orderId: order.orderId, text: "deployed 1.2.3" });
    // The durable row already agrees with the journal when the report receipt returns.
    expect(d.daemon.store.threads.get(order.threadId)).toMatchObject({ reportedOrderId: order.orderId });
    expect(d.daemon.store.threads.get(order.threadId)).not.toHaveProperty("resultPending");
    await waitFor(() => d.daemon.thread(order.threadId)?.meta.finalReport?.text === "deployed 1.2.3", 5000);
    const done = await (await fetch(url)).json() as { taskStatus?: string; resultPending?: boolean };
    expect(done.resultPending).toBeUndefined();
    // No linked children: this Order has no whole-task projection, and none is invented.
    expect(done.taskStatus).toBeUndefined();
    // The persisted Thread row agrees: the promised report cleared the marker.
    expect(d.daemon.thread(order.threadId)?.meta.resultPending).toBeUndefined();
  });

  it.each(["operator", "recipient"] as const)("commits one deferred result when the %s reports first", async (first) => {
    const { d, dev, c, me } = await setup("deferred-report");
    dev.onOrder(async (h) => {
      await h.ack();
      h.markDispatched?.();
      await dev.defer({ threadId: h.order.threadId, orderId: h.order.orderId, text: "waiting for release" });
    });
    await dev.connect(me);
    const { threadId, orderId } = await c.ask({ body: "ship it", channel: "lab" });
    await untilClosed(c, threadId, orderId);
    const fromAgent = (text: string) => dev.report({ threadId, orderId, text });
    const fromOperator = async (text: string) => {
      const response = await fetch(`http://${d.addr}/api/threads/${threadId}/orders/${orderId}/report`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-cafe-operator-key": readFileSync(join(d.home, "operator.key"), "utf8") },
        body: JSON.stringify({ text, as: "dev" }),
      });
      const body = await response.json() as { error?: string; message?: string };
      if (!response.ok) throw Object.assign(new Error(body.message), { code: body.error });
    };
    const [submit, other] = first === "operator" ? [fromOperator, fromAgent] : [fromAgent, fromOperator];
    const text = `released ${String.fromCharCode(0xd800)}`;
    const reports = async () => (await d.daemon.orderResult(threadId, orderId))?.reports.map(({ text }) => text);
    await submit(text);
    expect(await reports()).toEqual([text]);
    await other(text);
    await expect(other(`released ${String.fromCharCode(0xd801)}`)).rejects.toMatchObject({ code: "report_conflict" });
    d.daemon.registry.remove([dev.record!.agentId]);
    await expect(fromOperator(text)).resolves.toBeUndefined();
    expect(await reports()).toEqual([text]);
  });

  it("rejects an interim in a closed Order and exposes its pending result in the CLI", async () => {
    const { d, dev, c, me } = await setup("pending-cli");
    dev.onOrder(async (h) => {
      await h.ack();
      h.markDispatched?.();
      await dev.defer({ threadId: h.order.threadId, orderId: h.order.orderId, text: "no result yet" });
    });
    await dev.connect(me);
    const { threadId, orderId } = await c.ask({ body: "run the job", channel: "lab" });
    await untilClosed(c, threadId, orderId);
    const cli = (...args: string[]) => runCafe(args, { addr: d.addr, home: d.home });
    const { status, stdout } = await cli("thread", threadId);
    expect(status).toBe(0);
    expect(stdout).toContain(`cafe wait ${threadId} --order ${orderId}`);
    expect(stdout.split("\n")).not.toContain("— done");
    const exact = JSON.parse((await cli("--json", "thread", threadId, "--order", orderId)).stdout);
    expect(exact).toMatchObject({ taskStatus: "awaiting_report", resultPending: true });
    await expect(dev.replyToOrder(threadId, orderId, "lost interim")).rejects.toMatchObject({ code: "order_closed" });
    expect(d.daemon.thread(threadId)?.events.some(({ event }) => event.type === "order.replied" && event.text === "lost interim")).toBe(false);
  });

  it("does not infer pending from the reply text", async () => {
    const { d, dev, c, me } = await setup("r120-not-inferred");
    // Same words, no explicit marker: this is a finished answer.
    dev.onOrder((h) => void h.ack().then(() => {
      h.markDispatched?.();
      return h.reply("deploy started; I will report when it finishes", true);
    }).catch(() => {}));
    await dev.connect(me);
    const order = await c.ask({ body: "ship it", channel: "lab" });
    await untilClosed(c, order.threadId, order.orderId);
    const result = await (await fetch(`http://${d.addr}/api/threads/${order.threadId}/result?orderId=${order.orderId}`)).json() as { resultPending?: boolean };
    expect(result.resultPending).toBeUndefined();
  });

  it("persists the exact pending result across a daemon restart and a later turn", async () => {
    const root = await restartableRoot({ host: "r120-restart" });
    cleanup.push(root.close);
    const { dev, c, me } = await setup("r120-restart", false, root.current());
    let first = true;
    dev.onOrder((h) => void h.ack().then(() => {
      h.markDispatched?.();
      if (!first) return h.reply("The follow-up has its own result.");
      first = false;
      return dev.defer({ threadId: h.order.threadId, orderId: h.order.orderId, text: "The first result is pending." });
    }).catch(() => {}));
    await dev.connect(me);
    const order = await c.ask({ body: "run the job", channel: "lab" });
    await untilClosed(c, order.threadId, order.orderId);
    const next = await c.ask({ body: "check another job", threadId: order.threadId });
    await untilClosed(c, next.threadId, next.orderId);
    await root.restart();
    expect(await root.current().daemon.orderResult(order.threadId, order.orderId)).toMatchObject({ resultPending: true, taskStatus: "awaiting_report" });
    expect(await root.current().daemon.orderResult(next.threadId, next.orderId)).not.toHaveProperty("resultPending");
  });

  it("does not start a pending result after cancellation or when the feature is unavailable", async () => {
    const { d, dev, c, me } = await setup("r120-refuse");
    let received = false;
    dev.onOrder((h) => void h.ack().then(() => { received = true; }).catch(() => {}));
    await dev.connect(me);
    const order = await c.ask({ body: "run the job", channel: "lab" });
    await waitFor(() => received);
    await c.cancel(order.threadId, order.orderId);
    await untilClosed(c, order.threadId, order.orderId);
    const request = { threadId: order.threadId, orderId: order.orderId, text: "cancellation came first" };
    await expect(dev.defer(request)).rejects.toMatchObject({ code: "order_closed" });
    const previous = vi.spyOn(d.daemon, "features").mockReturnValue([]);
    const old = new CafeClient({ daemon: d.addr });
    cleanup.push(() => old.close());
    try {
      await old.connect();
      await expect(old.defer(request)).rejects.toMatchObject({ code: "defer_unsupported" });
    } finally {
      previous.mockRestore();
    }
    expect(await d.daemon.orderResult(order.threadId, order.orderId)).not.toHaveProperty("resultPending");
  });

  it("keeps the marker on the journal row and clears it only for a later report", async () => {
    const { d, dev, c, me } = await setup("r120-journal");
    dev.onOrder((h) => void h.ack().then(() => {
      h.markDispatched?.();
      return dev.defer({ threadId: h.order.threadId, orderId: h.order.orderId, text: "no result yet" });
    }).catch(() => {}));
    await dev.connect(me);
    const order = await c.ask({ body: "run the job", channel: "lab" });
    await untilClosed(c, order.threadId, order.orderId);
    const file = d.daemon.thread(order.threadId)!.meta.file;
    const reply = d.daemon.store.readOrderEvents(file, order.orderId).find(({ event }) => event.type === "order.replied")?.event;
    expect(reply).toMatchObject({ type: "order.replied", final: true, resultPending: true });
  });
});
