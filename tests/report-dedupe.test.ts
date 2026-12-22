import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { teamResumeStore } from "../packages/pi-extension/src/cafe.ts";
import { customer, identity, startDaemon, untilClosed, waitFor, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

describe("an explicit result report with the same text as the final answer (#348)", () => {
  it.each([
    { mode: "root" },
    { mode: "daemon" },
    { mode: "daemon", config: { root: "127.0.0.1:1", security: { mode: "tls", tls: { port: 0 } } } },
  ] as const)("returns a local report when the upstream cannot receive this origin ($mode)", async (opts) => {
    const cafeHome = mkdtempSync(join(tmpdir(), "cafe-r348-"));
    const saved = process.env.CAFE_HOME;
    process.env.CAFE_HOME = cafeHome;
    cleanup.push(() => { process.env.CAFE_HOME = saved; rmSync(cafeHome, { recursive: true, force: true }); });
    const d = await startDaemon("r348", opts);
    cleanup.push(d.stop);
    d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "orchestrator", channels: ["lab"] }] }));
    const me = identity("dev", { team: "lab", teamChannel: "lab", member: "dev", duty: "orchestrator", channels: ["lab"], mode: "headless" });
    const dev = new CafeClient({ daemon: d.addr, resumeStore: teamResumeStore(me) });
    cleanup.push(() => dev.close());
    dev.onOrder((h) => void h.ack().then(() => { h.markDispatched?.(); return h.reply("r96 shipped on main", true); }).catch(() => {}));
    await dev.connect(me);
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const order = await c.ask({ body: "did r96 ship?", channel: "lab" });
    await untilClosed(c, order.threadId, order.orderId);

    const report = { threadId: order.threadId, orderId: order.orderId, text: "r96 shipped on main" };
    const first = await dev.report(report);
    const retry = await dev.report(report);
    const file = d.daemon.thread(order.threadId)!.meta.file;
    const events = d.daemon.store.readOrderEvents(file, order.orderId);
    const eventId = events.find(({ event }) => event.type === "order.reported")!.eventId;
    const expected = { eventId, threadId: order.threadId, orderId: order.orderId, sync: "local" };
    expect(first).toEqual({ ...expected, reported: true });
    expect(retry).toEqual({ ...expected, reported: false });
    const types = events.map((e) => e.event.type);
    expect(types.filter((t) => t === "order.reported")).toHaveLength(1);
    expect(types.filter((t) => t === "order.replied")).toHaveLength(1);

    // A later, different result is not a duplicate of the answer and must still be recorded.
    await dev.report({ threadId: order.threadId, orderId: order.orderId, text: "LONG-DONE" });
    await waitFor(() => d.daemon.thread(order.threadId)?.meta.finalReport?.text === "LONG-DONE", 5000);
    const after = d.daemon.store.readOrderEvents(file, order.orderId).map((e) => e.event.type);
    expect(after.filter((t) => t === "order.reported")).toHaveLength(2);

    const sendReport = () => fetch(`http://${d.addr}/api/threads/${order.threadId}/orders/${order.orderId}/report`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-operator-key": readFileSync(join(d.home, "operator.key"), "utf8") },
      body: JSON.stringify({ text: "operator verified the deployment" }),
    });
    const operator = await sendReport();
    expect(operator.status).toBe(200);
    const operatorReceipt = await operator.json();
    const operatorEvents = d.daemon.store.readOrderEvents(file, order.orderId).filter(({ event }) => event.type === "order.reported" && event.source === "operator");
    expect(operatorEvents).toHaveLength(1);
    expect(operatorReceipt).toEqual({ ...expected, eventId: operatorEvents[0]!.eventId, reported: true });
    const operatorRetry = await sendReport();
    expect(operatorRetry.status).toBe(200);
    expect(await operatorRetry.json()).toEqual({ ...operatorReceipt, reported: false });
  });
});
