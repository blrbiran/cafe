import type { ThreadEventBody } from "@cafe/protocol";
import { expect, it } from "vitest";
import { allowsEventAfterClose, prepareEventDisposition } from "../packages/daemon/src/event-preparation.ts";

const finalAccepted = { type: "order.final-accepted", agentId: "agent", assignmentId: "assignment", replyEventId: "reply", text: "result" } as const;
const heartbeat = { type: "order.heartbeat", agentId: "agent" } as const;

it.each([
  [{ type: "subthread.closed", childThreadId: "child", status: "done", summary: "child" }, true],
  [{ type: "order.replied", agentId: "agent", text: "final", final: true, auditOnly: true }, true],
  [{ type: "order.replied", agentId: "agent", text: "partial", final: false }, false],
  [{ type: "order.reported", agentId: "agent", text: "result" }, true],
  [{ type: "order.closed", status: "done" }, false],
  [heartbeat, false],
] as const)("preserves the ordinary post-close rule for %j", (event, allowed) => {
  expect(allowsEventAfterClose({ event, at: 1 }, { at: 2 }, false)).toBe(allowed);
});

// #332 (Round 170): the Host that wrote the close may accept a final after it (a member that had not
// answered when the question closed); time and replay no longer matter, identity does.
it.each([
  [9, "owner", "owner", true, true],
  [10, "owner", "owner", true, true],
  [11, "owner", "owner", true, true],
  [9, "other", "owner", true, false],
  [9, undefined, undefined, true, false],
  [9, "owner", "owner", false, true],
  [11, "owner", "owner", false, true],
  [11, "other", "owner", false, false],
] as const)("checks final acceptance at %s from %s for close by %s (authenticated: %s)", (at, emitter, owner, authenticated, allowed) => {
  expect(allowsEventAfterClose({ event: finalAccepted, at, eventHostId: emitter }, { at: 10, eventHostId: owner }, authenticated)).toBe(allowed);
});

it("allows a delayed delivery only on authenticated replay with an assignment ID", () => {
  const event = { type: "order.delivered", agentId: "agent", assignmentId: "assignment" } as const;
  const env = { event, at: 11, eventHostId: "worker" };
  const close = { at: 10, eventHostId: "owner" };
  expect(allowsEventAfterClose(env, close, true)).toBe(true);
  expect(allowsEventAfterClose(env, close, false)).toBe(false);
  expect(allowsEventAfterClose({ ...env, event: { ...event, assignmentId: undefined } }, close, true)).toBe(false);
});

it("keeps failed-target rejection separate from journal eligibility", () => {
  const suppressed: ThreadEventBody[] = [heartbeat, { type: "order.acked", agentId: "agent" },
    { type: "order.declined", agentId: "agent", reason: "declined" }, { type: "order.failed", agentId: "agent", reason: "failed" }];
  for (const event of suppressed) expect(prepareEventDisposition(event, true)).toBe("skip");
  expect(prepareEventDisposition(heartbeat, false)).toBe("live-only");
  expect(prepareEventDisposition(suppressed[1]!, false)).toBe("persist");
  expect(prepareEventDisposition(finalAccepted, true)).toBe("persist");
  expect(prepareEventDisposition({ type: "order.dispatch-failed", agentId: "agent", assignmentId: "assignment", reason: "failed" }, true)).toBe("persist");
});
