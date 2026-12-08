import type { Order, ThreadEnvelope, ThreadEventBody } from "@cafe/protocol";
import { expect, it } from "vitest";
import { applyThreadState, newThreadMeta, turnResponders } from "../packages/daemon/src/domain/thread-state.ts";

// Round 96: a follow-up goes to the previous turn's final responders. "Before the close" used to be
// `reply.at < closedAt` in milliseconds, but the last answer of a turn closes it in the same
// callback, so it nearly always shares the close's millisecond and was dropped: a two-member
// broadcast's follow-up went to the first answerer only instead of asking which one (the
// `team-sessions` "routes to: <team>" flake of Rounds 92–96). The order of events decides now.
const order: Order = {
  threadId: "t", orderId: "o1", kind: "order", turn: 1, createdAt: 1,
  from: { id: "cli:owner", host: "h", address: "cli@h" },
  body: "stand up", chain: [], depth: 0, history: [],
};
let n = 0;
const env = (at: number, event: ThreadEventBody, orderId = order.orderId): ThreadEnvelope => ({ at, event, orderId, threadId: "t", host: "h", eventId: `e${++n}` });

function fold(events: ThreadEnvelope[]) {
  const meta = newThreadMeta(events[0]!, "/x/t.jsonl", (b) => b);
  for (const e of events) applyThreadState(meta, e, () => undefined, (b) => b);
  return meta;
}

it("counts every final answer recorded before the close, even in the close's millisecond", () => {
  const meta = fold([
    env(1, { type: "order.created", order }),
    env(2, { type: "order.routed", decision: { targets: ["a", "b"], candidates: [], mode: "multicast", router: "rules", reason: "broadcast" } }),
    env(5, { type: "order.replied", agentId: "a", text: "A", final: true }),
    env(5, { type: "order.replied", agentId: "b", text: "B", final: true }),
    env(5, { type: "order.closed", status: "done" }),
  ]);
  expect(turnResponders(meta)).toEqual(["a", "b"]);
});

it("leaves out a final answer recorded after the close, even in the close's millisecond", () => {
  const meta = fold([
    env(1, { type: "order.created", order }),
    env(2, { type: "order.routed", decision: { targets: ["a", "b"], candidates: [], mode: "multicast", router: "rules", reason: "broadcast" } }),
    env(5, { type: "order.replied", agentId: "a", text: "A", final: true }),
    env(5, { type: "order.closed", status: "done" }),
    env(5, { type: "order.replied", agentId: "b", text: "late", final: true }),
  ]);
  expect(turnResponders(meta)).toEqual(["a"]);
});

it("reads a row written before replies were marked by the close's time, ties included", () => {
  const meta = fold([
    env(1, { type: "order.created", order }),
    env(5, { type: "order.replied", agentId: "a", text: "A", final: true }),
    env(5, { type: "order.closed", status: "done" }),
  ]);
  for (const r of meta.replies) delete (r as { late?: boolean }).late;
  meta.replies.push({ agentId: "b", text: "late", at: 6 });
  expect(turnResponders(meta)).toEqual(["a"]);
});
