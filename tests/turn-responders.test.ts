import type { ThreadEnvelope, ThreadEventBody } from "@cafe/protocol";
import { expect, it } from "vitest";
import { applyThreadState, newThreadMeta, turnResponders } from "../packages/daemon/src/domain/thread-state.ts";
import { envelope, order as makeOrder } from "./fixtures/envelopes.ts";

// Round 96: a follow-up goes to the previous turn's final responders. "Before the close" used to be
// `reply.at < closedAt` in milliseconds, but the last answer of a turn closes it in the same
// callback, so it nearly always shares the close's millisecond and was dropped: a two-member
// broadcast's follow-up went to the first answerer only instead of asking which one (the
// `team-sessions` "routes to: <team>" flake of Rounds 92–96). The order of events decides now.
const order = makeOrder({ threadId: "t", createdAt: 1, from: { id: "cli:owner", host: "h", address: "cli@h" }, body: "stand up" });
let n = 0;
const env = (at: number, event: ThreadEventBody, orderId = order.orderId): ThreadEnvelope =>
  envelope(event, { eventId: `e${++n}`, threadId: "t", orderId, host: "h", at });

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

// Walkthrough P3-2: the Thread keeps the address its latest Order was sent to (no history scan to name it).
it("records the address a turn was sent to, and forgets it on a turn sent without one", () => {
  const asked = makeOrder({ threadId: "t", createdAt: 1, from: { id: "cli:owner", host: "h", address: "cli@h" }, body: "hi", to: "nobody-here" });
  const meta = fold([env(1, { type: "order.created", order: asked }, asked.orderId), env(2, { type: "order.closed", status: "failed" }, asked.orderId)]);
  expect(meta.to).toBe("nobody-here");
  const next = makeOrder({ orderId: "o2", threadId: "t", createdAt: 3, turn: 2, from: { id: "cli:owner", host: "h", address: "cli@h" }, body: "again" });
  applyThreadState(meta, env(3, { type: "order.created", order: next }, next.orderId), () => undefined, (b) => b);
  expect(meta.to).toBeUndefined();
});
