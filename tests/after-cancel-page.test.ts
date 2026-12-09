import { expect, it } from "vitest";
import { afterCancelEventIds, type ThreadEventBody } from "@cafe/protocol";
import { envelope } from "./fixtures/envelopes.ts";

// r53 (r52 review item 9): a late reply is marked even when its page does not hold the cancel.
const env = (eventId: string, at: number, event: ThreadEventBody, orderId = "o1") => envelope(event, { eventId, threadId: "t", orderId, at });

it("marks a reply written after the latest Order's cancel, with or without the cancel on the page", () => {
  const before = env("e1", 10, { type: "order.replied", agentId: "a", text: "working", final: false });
  const closed = env("e2", 20, { type: "order.closed", status: "cancelled" });
  const after = env("e3", 30, { type: "order.replied", agentId: "a", text: "done", final: true });
  expect([...afterCancelEventIds([before, closed, after])]).toEqual(["e3"]);
  // The newest page alone: no order.closed on it, but the meta says the Order was cancelled at 20.
  expect([...afterCancelEventIds([after], { orderId: "o1", at: 20 })]).toEqual(["e3"]);
  // An older page: replies before the cancel stay unmarked.
  expect([...afterCancelEventIds([before], { orderId: "o1", at: 20 })]).toEqual([]);
  // Another Order in the Thread is not affected.
  expect([...afterCancelEventIds([env("e4", 40, { type: "order.replied", agentId: "a", text: "x", final: true }, "o2")], { orderId: "o1", at: 20 })]).toEqual([]);
});
