import { describe, expect, it } from "vitest";
import { projectTaskStatus, projectThreadTaskStatus, type ThreadEnvelope, type ThreadEventBody, type ThreadMeta } from "@cafe/protocol";
import { awaitingReport, workFinished } from "@cafe/protocol/order-wait";
import { applyThreadState, newThreadMeta } from "../packages/daemon/src/domain/thread-state.ts";
import { projectOrderResult } from "../packages/daemon/src/domain/order-result.ts";
import { formatThreadRow } from "../packages/cli/src/thread-row.ts";
import { envelope, order } from "./fixtures/envelopes.ts";
import { barista, customer, identity, startDaemon, untilClosed, useCleanup, waitFor } from "./helpers.ts";
import type { CafeClient, OrderHandle } from "@cafe/protocol/client";

const cleanup = useCleanup();

const from = { id: "lead", address: "lead@hub", host: "hub" };
const parent = order({ threadId: "p", orderId: "p1", createdAt: 1, from });
const env = (at: number, event: ThreadEventBody): ThreadEnvelope => envelope(event, { threadId: "p", orderId: "p1", at, host: "hub" });
const create = env(1, { type: "order.created", order: parent });
const answer = env(2, { type: "order.replied", agentId: "lead", text: "Handed out", final: true });
const close = env(2, { type: "order.closed", status: "done", linkedOpen: 1 });
const report = env(5, { type: "order.reported", agentId: "lead", text: "The result" });
const ended = env(5, { type: "subthread.closed", childThreadId: "c", childOrderId: "c1", status: "failed", summary: "piece" });
const meta = (events: ThreadEnvelope[]) => {
  const m = newThreadMeta(create, "p.jsonl", (s) => s);
  for (const e of [create, answer, close, ...events]) applyThreadState(m, e, () => undefined, (s) => s);
  return m;
};
const child = (m: Partial<ThreadMeta> = {}) => ({ ...meta([]), threadId: "c", orderId: "c1", parentThreadId: "p", parentOrderId: "p1", origin: "agent" as const, status: "failed" as const, createdAt: 2, closedAt: 5, ...m });
const exact = (events: ThreadEnvelope[], children: ThreadMeta[]) => projectOrderResult({
  threadId: "p", orderId: "p1", meta: meta(events), events: [create, answer, close, ...events], children: () => children,
  replyAddress: () => undefined, declineAddress: () => ({}),
}).result;

describe("delivery is based on the child result, not its dispatch", () => {
  it("uses the order of a report and a local close in the same millisecond", () => {
    expect(projectTaskStatus(meta([report, ended]), [child()])).toBe("awaiting_report");
    expect(projectThreadTaskStatus(meta([ended, report]), [child()])).toBe("done");
    expect(exact([report, ended], [child()])).toMatchObject({ status: "done", taskStatus: "awaiting_report", reports: [{ text: "The result" }] });
    expect(exact([ended, report], [child()]).taskStatus).toBe("done");
  });

  it("does not use the receiver's event order as a cross-host delivery witness", () => {
    const remoteReport = { ...report, host: "other" };
    expect(projectTaskStatus(meta([ended, remoteReport]), [child({ closedAt: 6 })])).toBe("awaiting_report");
    expect(projectTaskStatus(meta([remoteReport, ended]), [child({ closedAt: 4 })])).toBe("done");
  });

  it("does not declare completion if an acknowledged child is absent or moved to another parent", () => {
    expect(exact([report], []).taskStatus).toBe("unknown");
    expect(exact([report, ended], [child({ threadId: "other-child", orderId: "other-round", closedAt: 3 })]).taskStatus).toBe("unknown");
  });

  it("does not mistake a recorded clarification answer for unknown linked work", () => {
    const q = child({ clarification: { orderId: "question", question: "Which branch?" }, turns: 2, status: "done" });
    const ordinaryClose = env(2, { type: "order.closed", status: "done" });
    const journal = [create, answer, ordinaryClose, ended, report];
    const result = projectOrderResult({ threadId: "p", orderId: "p1", meta: meta([ended, report]), events: journal, children: () => [q], replyAddress: () => undefined, declineAddress: () => ({}) }).result;
    expect(result.taskStatus).toBe("done");
  });

  it("uses only known progress, even if a previous result exists", () => {
    expect(awaitingReport({ status: "done", taskStatus: "awaiting_report", reports: 1, pendingChildren: 0 })).toBe(true);
    expect(awaitingReport({ status: "done", taskStatus: "working", reports: 1, pendingChildren: 1 })).toBe(true);
    expect(awaitingReport({ status: "done", taskStatus: "done", reports: 1, pendingChildren: 1 })).toBe(true);
    expect(workFinished({ taskStatus: "unknown", pendingChildren: 0 })).toBe(false);
    expect(projectTaskStatus(meta([report, ended]), [], true)).toBe("unknown");
  });

  it("renews a report with the same text only after the unfinished work has ended", async () => {
    const d = await startDaemon("delivery-retry", { mode: "root" });
    cleanup.push(d.stop);
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    let lead: CafeClient;
    const tasks: OrderHandle[] = [];
    const dev = await barista(d.addr, identity("dev", { concurrency: 2 }), async (h) => { await h.ack(); tasks.push(h); });
    cleanup.push(() => dev.client.close());
    const front = await barista(d.addr, identity("lead"), async (h) => {
      await h.ack();
      for (const body of ["first piece", "second piece"]) await lead.ask({ body, to: "dev", parentThreadId: h.order.threadId, parentOrderId: h.order.orderId });
      await h.reply("Handed out");
    });
    lead = front.client;
    cleanup.push(() => lead.close());
    const p = await c.ask({ body: "Deliver both pieces", to: "lead" });
    await untilClosed(c, p.threadId, p.orderId);
    await waitFor(() => tasks.length === 2);
    const report = () => lead.report({ threadId: p.threadId, orderId: p.orderId, text: "Summary" });
    const first = await report();
    expect(first?.eventId).toBeTruthy();
    expect((await report())?.eventId).toBe(first?.eventId);
    await tasks[0]!.reply("verified");
    await untilClosed(c, tasks[0]!.order.threadId, tasks[0]!.order.orderId);
    expect((await report())?.eventId).toBe(first?.eventId);
    await tasks[1]!.decline("could not finish");
    await untilClosed(c, tasks[1]!.order.threadId, tasks[1]!.order.orderId);
    await waitFor(async () => (await d.daemon.orderResult(p.threadId, p.orderId))?.taskStatus === "awaiting_report");
    const last = await report();
    expect(last?.eventId).not.toBe(first?.eventId);
    expect((await report())?.eventId).toBe(last?.eventId);
    expect((await d.daemon.orderResult(p.threadId, p.orderId))?.taskStatus).toBe("done");
  });

  it("shows task progress on a list row without reopening an execution", () => {
    const row = meta([report, ended]);
    expect(formatThreadRow({ ...row, taskStatus: "awaiting_report" }, new Map(), () => "time")).toMatch(/^awaiting_report\s+p\s/);
  });
});
