import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { asCustom, orders, usePiExtensionFixture } from "./harness/pi-extension.ts";
import { barista, identity, waitFor } from "./helpers.ts";

/** #410: a managed Pi session asks before it starts or wakes for Cafe work, and obeys a task stop. */
let dir = "";
const { setup } = usePiExtensionFixture((d) => { dir = d; });
const OWNER = "c".repeat(64);

async function ask(addr: string, body: string) {
  const res = await fetch(`http://${addr}/api/orders`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": OWNER }, body: JSON.stringify({ body, to: "widgets" }) });
  expect(res.status).toBe(200);
  return await res.json() as { threadId: string; orderId: string };
}
async function stop(addr: string, root: { threadId: string; orderId: string }) {
  const res = await fetch(`http://${addr}/api/threads/${root.threadId}/orders/${root.orderId}/stop`, { method: "POST", headers: { "x-cafe-order-owner": OWNER } });
  expect(res.status).toBe(200);
  return await res.json() as { state: string; reasons: string[] };
}

describe("managed Pi session and task stop (#410)", () => {
  it("aborts the run working on a stopped task and then reads Stopped", async () => {
    const { pi, root } = await setup();
    const task = await ask(root.addr, "build it");
    await waitFor(() => orders(pi).length === 1);
    expect(orders(pi)[0]!.message.details.grantId).toBeTypeOf("string");
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    const before = pi.aborts();
    expect((await stop(root.addr, task)).state).not.toBe("stopped");
    await waitFor(() => pi.aborts() > before);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: true }, dir);
    await waitFor(() => root.daemon.taskStopOf(task.threadId, task.orderId)?.state === "stopped", 5000);
  }, 30_000);

  it("never injects a queued Order of a task stopped before its turn", async () => {
    const { pi, root } = await setup();
    pi.setIdle(false);
    const task = await ask(root.addr, "queued work");
    await waitFor(() => root.daemon.thread(task.threadId)?.meta.status === "working" || root.daemon.thread(task.threadId)?.meta.status === "delivering");
    await new Promise((r) => setTimeout(r, 200));
    expect(orders(pi)).toHaveLength(0);
    await stop(root.addr, task);
    pi.setIdle(true);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    await new Promise((r) => setTimeout(r, 300));
    expect(orders(pi)).toHaveLength(0);
    await waitFor(() => root.daemon.taskStopOf(task.threadId, task.orderId)?.state === "stopped", 5000);
  }, 30_000);

  it("treats a continued run as one run: a stop during the continuation aborts it, and settling clears the grant", async () => {
    const { pi, root } = await setup();
    const task = await ask(root.addr, "build it");
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    // Pi continues the run (a queued follow-up): another agent_start before it settles.
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    const before = pi.aborts();
    await stop(root.addr, task);
    await waitFor(() => pi.aborts() > before);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: true }, dir);
    await waitFor(() => root.daemon.taskStopOf(task.threadId, task.orderId)?.state === "stopped", 5000);
  }, 30_000);

  it("joins an independent ask made while working on a task to that task", async () => {
    const { pi, root } = await setup();
    const task = await ask(root.addr, "build it");
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    const tester = await barista(root.addr, identity("tester"), async (h) => { await h.ack(); });
    const out = await pi.tools.get("cafe_ask").execute("a1", { body: "is the spec final?", to: "tester" });
    tester.client.close();
    const threadId = /threadId "?([0-9A-Z]{26})/.exec(JSON.stringify(out.content))![1]!;
    await waitFor(() => !!root.daemon.metaOf(threadId));
    expect(root.daemon.metaOf(threadId)?.task).toEqual({ threadId: task.threadId, orderId: task.orderId, host: root.daemon.host });
  }, 30_000);

  it("lists in an observation only the failed Orders whose task can still start work", async () => {
    writeFileSync(join(dir, ".cafe"), "name: demo\nteam:\n  members:\n    - { name: orch, duty: orchestrator }\n    - { name: widgets, observer: true }\n");
    process.env.CAFE_TEAM_DIR = dir;
    process.env.CAFE_TEAM_MEMBER = "widgets";
    try {
      const { pi, root } = await setup(35);
      // The observer is busy while both Orders fail, so one observation covers both.
      pi.setIdle(false);
      const dev = await barista(root.addr, identity("dev", { channels: ["demo"] }), async (h) => { await h.decline("cannot do it"); });
      const failed = async (body: string) => {
        const res = await fetch(`http://${root.addr}/api/orders`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": OWNER }, body: JSON.stringify({ body, to: "dev", channel: "demo" }) });
        expect(res.status).toBe(200);
        const created = await res.json() as { threadId: string; orderId: string };
        await waitFor(() => root.daemon.thread(created.threadId)?.meta.status === "failed");
        return created;
      };
      const stopped = await failed("first job");
      const live = await failed("second job");
      await stop(root.addr, stopped);
      await new Promise((r) => setTimeout(r, 300));
      pi.setIdle(true);
      await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
      await waitFor(() => pi.sent.some((s) => s.options.triggerTurn && s.message.customType === "cafe-observation"), 5000);
      const wake = pi.sent.find((s) => s.message.customType === "cafe-observation")!;
      expect(wake.message.content).toContain(live.orderId);
      expect(wake.message.content).not.toContain(stopped.orderId);
      dev.client.close();
    } finally {
      delete process.env.CAFE_TEAM_DIR;
      delete process.env.CAFE_TEAM_MEMBER;
    }
  }, 30_000);

  it("starts nothing when the daemon cannot answer the start request", async () => {
    const { pi, root } = await setup();
    const control = (root.daemon as unknown as { taskControl: { start: (...a: unknown[]) => unknown } }).taskControl;
    control.start = () => { throw new Error("no answer"); };
    const task = await ask(root.addr, "build it");
    await waitFor(() => root.daemon.thread(task.threadId)?.meta.status === "working");
    await new Promise((r) => setTimeout(r, 2_500));
    expect(orders(pi)).toHaveLength(0);
    // Once the daemon answers again, the same Order starts.
    delete (control as { start?: unknown }).start;
    await waitFor(() => orders(pi).length === 1, 8000);
  }, 30_000);
});
