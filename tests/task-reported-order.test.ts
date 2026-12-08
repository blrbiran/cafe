import { projectTaskStatus, projectThreadTaskStatus, type Order, type ThreadEnvelope, type ThreadEventBody, type ThreadMeta } from "@cafe/protocol";
import { expect, it } from "vitest";
import { projectOrderResult } from "../packages/daemon/src/domain/order-result.ts";
import { applyThreadState, newThreadMeta } from "../packages/daemon/src/domain/thread-state.ts";

// Round 97: "the front door answered after its child work finished" was `child.closedAt <
// parent.finalReplyAt` in milliseconds. The front door hears of the close and answers in the same
// millisecond often enough that a finished task read "awaiting report" (the `cli.test.ts` "shows
// exact historical replies and task status" flake of Round 96). When the parent Thread recorded the
// child's `subthread.closed`, the order of events decides; otherwise the time does, a tie counting
// as reported.
const parentOrder: Order = {
  threadId: "p", orderId: "po", kind: "order", turn: 1, createdAt: 1,
  from: { id: "frontdoor", host: "h", address: "frontdoor@h" },
  body: "build it", chain: [], depth: 0, history: [],
};
const childOrder: Order = {
  threadId: "c", orderId: "co", kind: "order", turn: 1, createdAt: 2,
  from: { id: "frontdoor", host: "h", address: "frontdoor@h" }, origin: "agent",
  parentThreadId: "p", parentOrderId: "po",
  body: "part of it", chain: [], depth: 1, history: [],
};
let n = 0;
const env = (threadId: string, orderId: string, at: number, event: ThreadEventBody): ThreadEnvelope => ({ at, event, orderId, threadId, host: "h", eventId: `e${++n}` });
const fold = (events: ThreadEnvelope[]): ThreadMeta => {
  const meta = newThreadMeta(events[0]!, `/x/${events[0]!.threadId}.jsonl`, (b) => b);
  for (const e of events) applyThreadState(meta, e, () => undefined, (b) => b);
  return meta;
};
const child = (closedAt: number) => fold([
  env("c", "co", 2, { type: "order.created", order: childOrder }),
  env("c", "co", closedAt, { type: "order.replied", agentId: "worker", text: "part done", final: true }),
  env("c", "co", closedAt, { type: "order.closed", status: "done" }),
]);
const created = env("p", "po", 1, { type: "order.created", order: parentOrder });
const routed = env("p", "po", 1, { type: "order.routed", decision: { targets: ["frontdoor"], candidates: [], mode: "unicast", router: "rules", reason: "r" } });
const closedChild = (at: number) => env("p", "po", at, { type: "subthread.closed", childThreadId: "c", childOrderId: "co", status: "done", summary: "part of it" });
const answer = (at: number) => env("p", "po", at, { type: "order.replied", agentId: "frontdoor", text: "all done", final: true });
const close = (at: number) => env("p", "po", at, { type: "order.closed", status: "done" });

it("counts an answer recorded after the child's close as the report, in the same millisecond", () => {
  const parent = fold([created, routed, closedChild(5), answer(5), close(5)]);
  expect(projectTaskStatus(parent, [child(5)])).toBe("done");
  expect(projectThreadTaskStatus(parent, [child(5)])).toBe("done");
});

it("does not count an answer recorded before the child's close, in the same millisecond", () => {
  const parent = fold([created, routed, answer(5), close(5), closedChild(5)]);
  expect(projectTaskStatus(parent, [child(5)])).toBe("awaiting_report");
  expect(projectThreadTaskStatus(parent, [child(5)])).toBe("awaiting_report");
});

it("does not count an answer recorded before the child's close even when the clocks say otherwise", () => {
  const parent = fold([created, routed, answer(9), close(9), closedChild(9)]);
  expect(projectTaskStatus(parent, [child(5)])).toBe("awaiting_report");
});

it("falls back to the time, a tie counting as reported, without a parent-side close (another Host, an old row)", () => {
  const parent = fold([created, routed, answer(5), close(5)]);
  expect(projectTaskStatus(parent, [child(5)])).toBe("done");
  expect(projectTaskStatus(parent, [child(6)])).toBe("awaiting_report");
  const old = { ...parent, closedChildren: undefined, finalReplyChildren: undefined };
  expect(projectTaskStatus(old, [child(5)])).toBe("done");
});

it("starts a new turn without the earlier turn's closed children", () => {
  const next: Order = { ...parentOrder, orderId: "po2", turn: 2, createdAt: 10 };
  const parent = fold([created, routed, closedChild(5), answer(5), close(5), env("p", "po2", 10, { type: "order.created", order: next })]);
  expect(parent.closedChildren).toBeUndefined();
  expect(parent.finalReplyChildren).toBeUndefined();
});

it("reads the exact Order's result by event order too", () => {
  const meta = fold([created, routed, answer(5), close(5), closedChild(5)]);
  const project = (events: ThreadEnvelope[]) => projectOrderResult({
    threadId: "p", orderId: "po", meta, events, children: () => [child(5)], replyAddress: () => undefined, declineAddress: () => ({}),
  }).result.taskStatus;
  expect(project([created, routed, closedChild(5), answer(5), close(5)])).toBe("done");
  expect(project([created, routed, answer(5), close(5), closedChild(5)])).toBe("awaiting_report");
});
