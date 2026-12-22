import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { teamResumeStore } from "../packages/pi-extension/src/cafe.ts";
import { barista, customer, identity, startDaemon, untilClosed, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

/** E1 (#393): a wrong Order ID in a readable Thread must be corrected, not hidden as "no permission". */
it("tells an authorized observer which Order ID to use instead of hiding the Thread", async () => {
  const cafeHome = mkdtempSync(join(tmpdir(), "cafe-obsread-id-"));
  const saved = process.env.CAFE_HOME;
  process.env.CAFE_HOME = cafeHome;
  cleanup.push(() => { process.env.CAFE_HOME = saved; rmSync(cafeHome, { recursive: true, force: true }); });
  const d = await startDaemon("obs-id", { mode: "root" });
  cleanup.push(d.stop);
  d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [
    { name: "orch", duty: "orchestrator" }, { name: "mon", duty: "monitor", observer: true },
  ] }));
  const member = async (name: string, extra: Record<string, unknown>) => {
    const me = identity(name, { team: "lab", teamChannel: "lab", member: name, channels: ["lab"], ...extra });
    const c = new CafeClient({ daemon: d.addr, resumeStore: teamResumeStore(me) });
    cleanup.push(() => c.close());
    await c.connect(me);
    return c;
  };
  const orch = await member("orch", { duty: "orchestrator" });
  orch.onOrder((h) => void h.ack().then(() => h.reply("first answer", true)).catch(() => {}));
  const c = await customer(d.addr);
  cleanup.push(() => c.close());
  const first = await c.ask({ body: "first", channel: "lab", to: "orch" });
  await untilClosed(c, first.threadId, first.orderId);
  const second = await c.ask({ threadId: first.threadId, body: "second" });
  await untilClosed(c, second.threadId, second.orderId);
  const mon = await member("mon", { duty: "monitor", observer: true });

  // The thread ID used as an order ID: the readable Thread exists, so correct the ID.
  const wrong = await mon.observerRead(first.threadId, first.threadId).then(() => undefined, (e: Error) => e);
  expect(wrong).toMatchObject({ code: "order_not_in_thread" });
  expect(wrong?.message ?? "").toContain(second.orderId);
  expect(wrong?.message ?? "").toMatch(/omit orderId/i);
  expect(wrong?.message ?? "").not.toContain("no Thread you can read here");

  // An omitted orderId reads the current turn.
  const latest = await mon.observerRead(first.threadId);
  expect(latest.orderId).toBe(second.orderId);
  expect(latest.status).toBe("done");

  const outside = await barista(d.addr, identity("other", { channels: ["elsewhere"] }));
  cleanup.push(() => outside.client.close());
  const elsewhere = await c.ask({ body: "elsewhere", channel: "elsewhere", to: "other" });
  await untilClosed(c, elsewhere.threadId, elsewhere.orderId);
  await expect(mon.observerRead(elsewhere.threadId, elsewhere.orderId)).rejects.toMatchObject({ code: "not_found" });
  const visibleChild = await orch.ask({ body: "review", to: outside.rec.address, channel: "lab", parentThreadId: first.threadId, parentOrderId: second.orderId });
  const hiddenChild = await orch.ask({ body: "another review", to: outside.rec.address, channel: "elsewhere", parentThreadId: first.threadId, parentOrderId: second.orderId });
  await untilClosed(orch, hiddenChild.threadId, hiddenChild.orderId);
  await untilClosed(orch, visibleChild.threadId, visibleChild.orderId);
  const evidence = await mon.observerRead(first.threadId, second.orderId);
  expect(evidence.children).toEqual([{ threadId: visibleChild.threadId, orderId: visibleChild.orderId, outcome: "replied", status: "done" }]);
  expect(evidence.childrenPartial).toBe(true);

  // A foreign ID and an unknown ID both fail in the scope of the readable Thread.
  for (const wrongId of [elsewhere.orderId, "unknown-order"]) {
    await expect(mon.observerRead(first.threadId, wrongId)).rejects.toMatchObject({ code: "order_not_in_thread" });
    await expect(orch.orderResult(first.threadId, wrongId)).rejects.toMatchObject({ code: "not_found" });
  }

  // HTTP names the latest Order for the local caller.
  const http = await fetch(`http://${d.addr}/api/threads/${first.threadId}/result?orderId=${first.threadId}`);
  expect(http.status).toBe(400);
  const body = await http.json() as { error?: string; latestOrderId?: string };
  expect(body.error).toBe("order_not_in_thread");
  expect(body.latestOrderId).toBe(second.orderId);
  const operatorKey = (await import("node:fs")).readFileSync(join(d.home, "operator.key"), "utf8");
  const writeHeaders = { "content-type": "application/json", "x-cafe-operator-key": operatorKey };
  const writes = [
    ["report", `/api/threads/${first.threadId}/orders/${elsewhere.orderId}/report`, { text: "wrong order" }],
    ["stop", `/api/threads/${first.threadId}/orders/${elsewhere.orderId}/stop`, {}],
    ["reply", `/api/threads/${first.threadId}/orders/${elsewhere.orderId}/reply`, { agent: "orch", text: "wrong order" }],
  ] as const;
  for (const [operation, path, payload] of writes) {
    const response = await fetch(`http://${d.addr}${path}`, { method: "POST", headers: writeHeaders, body: JSON.stringify(payload) });
    expect(response.status, operation).toBe(400);
    expect(await response.json(), operation).toMatchObject({
      error: "order_not_in_thread", latestOrderId: second.orderId,
      message: expect.stringContaining(first.threadId),
    });
  }
  const unknown = await fetch(`http://${d.addr}/api/threads/unknown-thread/result?orderId=unknown-order`);
  expect(unknown.status).toBe(404);
});
