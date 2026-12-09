import type { ThreadEnvelope } from "@cafe/protocol";
import { expect, it } from "vitest";
import { isAssignedOrigin, isRecordedOwner, matchesAcceptedReply } from "../packages/daemon/src/domain/assignment-evidence.ts";

const from = { threadId: "t", orderId: "o", host: "owner", eventHostId: "host-identity" };

it("requires a recorded Host identity as well as the owning slug", () => {
  expect(isRecordedOwner(from, from)).toBe(true);
  expect(isRecordedOwner(from, { ...from, host: "other" })).toBe(false);
  expect(isRecordedOwner(from, { ...from, eventHostId: "other" })).toBe(false);
  const legacy = { ...from, eventHostId: undefined };
  expect(isRecordedOwner(legacy, legacy)).toBe(false);
});

it("binds an assignment to the exact Thread, Agent and Host", () => {
  const reference = { threadId: "t", assignment: { targetAgentId: "a", targetHostId: "host-identity" } };
  expect(isAssignedOrigin(from, "a", reference)).toBe(true);
  expect(isAssignedOrigin(from, "other", reference)).toBe(false);
  expect(isAssignedOrigin({ ...from, threadId: "other" }, "a", reference)).toBe(false);
  expect(isAssignedOrigin({ ...from, eventHostId: "other" }, "a", reference)).toBe(false);
});

it("only accepts a final decision matching the exact non-audit source reply", () => {
  const decision = { ...from, at: 2, eventId: "final", event: { type: "order.final-accepted", agentId: "a", assignmentId: "allocation", text: "answer", replyEventId: "reply" } } as const;
  const reply = { ...from, at: 1, eventId: "reply", event: { type: "order.replied", agentId: "a", assignmentId: "allocation", text: "answer", final: true, awaitingOwner: true } } as const;
  const withEvent = (overrides: Partial<Extract<ThreadEnvelope["event"], { type: "order.replied" }>>): ThreadEnvelope => ({ ...reply, event: { ...reply.event, ...overrides } });
  expect(matchesAcceptedReply(decision, reply)).toBe(true);
  const rejected: ThreadEnvelope[] = [
    { ...reply, threadId: "other" }, { ...reply, orderId: "other" },
    withEvent({ auditOnly: true }), withEvent({ final: false }), withEvent({ text: "other" }),
    withEvent({ awaitingOwner: undefined }), withEvent({ agentId: "other" }), withEvent({ assignmentId: "other" }),
  ];
  for (const candidate of rejected) expect(matchesAcceptedReply(decision, candidate)).toBe(false);
});

// Review CRITICAL (Round 103): a protocol-6 decision carries no attachments, so the proof must not
// compare it against an answer that has files (undefined !== [...]). The reference rule applies.
it("accepts a protocol-6 decision naming an answer that carries attachments", () => {
  const decision = { ...from, at: 2, eventId: "final", event: { type: "order.final-accepted", agentId: "a", assignmentId: "allocation", replyEventId: "reply" } } as const;
  const reply = {
    ...from, at: 1, eventId: "reply",
    event: { type: "order.replied", agentId: "a", assignmentId: "allocation", text: "answer", final: true, awaitingOwner: true, attachments: [{ id: "f1", name: "out.txt", mime: "text/plain", size: 3, sha256: "0".repeat(64), host: "owner" }] },
  } as unknown as ThreadEnvelope;
  expect(matchesAcceptedReply(decision, reply)).toBe(true);
  // A legacy decision that states different files is still refused.
  const legacy = { ...decision, event: { ...decision.event, text: "answer", attachments: [{ id: "f2", name: "x", mime: "text/plain", size: 1, sha256: "1".repeat(64), host: "owner" }] } } as const;
  expect(matchesAcceptedReply(legacy as unknown as ThreadEnvelope, reply)).toBe(false);
});
