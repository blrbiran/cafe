import { describe, expect, it } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { EVENT_COLUMN_NAMES, eventColumns, eventColumnValues, textHash } from "../packages/daemon/src/event-columns.ts";

/**
 * Round 85: one mapping from an event to the `events` columns. The write path, the importer and the
 * migration all call it, so this table is the whole specification of the mapping — every event type
 * appears here, and the NULL cases are asserted, not assumed.
 */
const at = 1_735_689_600_000;
const host = "h1";
const from = { id: "cli:owner", address: "cli@h1", host };
const order = (orderId = "o1", extra: Record<string, unknown> = {}) => ({
  orderId, threadId: "t1", kind: "order", from, body: "body", createdAt: at, turn: 1, chain: [], depth: 0, history: [], ...extra,
});
const env = (event: Record<string, unknown>, extra: Partial<ThreadEnvelope> = {}): ThreadEnvelope =>
  ({ eventId: "e1", threadId: "t1", orderId: "o1", host, at, event, ...extra } as unknown as ThreadEnvelope);

const empty = {
  agentId: null, assignmentId: null, previousOrderId: null, targetAgentId: null, childThreadId: null,
  fromHost: null, clarificationRecipient: null, source: null, textHash: null, needsHuman: null,
  final: null, finalAnswer: null, auditOnly: null, awaitingOwner: null, protected: null, status: null,
};

describe("eventColumns", () => {
  it("order.created carries the from host and no agent fact", () => {
    expect(eventColumns(env({ type: "order.created", order: order() }))).toEqual({ ...empty, type: "order.created", fromHost: host });
  });

  it("order.created marks needsHuman and the clarification recipient by presence", () => {
    expect(eventColumns(env({ type: "order.created", order: order("o1", { needsHuman: true, clarificationRecipient: { id: "a", address: "a@h1", host: "h2" } }) })))
      .toEqual({ ...empty, type: "order.created", fromHost: host, needsHuman: 1, clarificationRecipient: 1 });
  });

  it("order.replaced carries the previous order, the new order's from host, no scalar assignment", () => {
    expect(eventColumns(env({ type: "order.replaced", previousOrderId: "o0", order: order("o1"), decision: {}, assignments: [{ assignmentId: "as1" }] })))
      .toEqual({ ...empty, type: "order.replaced", previousOrderId: "o0", fromHost: host });
  });

  it("order.routed has no extracted fact beyond its type", () => {
    expect(eventColumns(env({ type: "order.routed", decision: { targets: [] } }))).toEqual({ ...empty, type: "order.routed" });
  });

  it("order.assigned takes the assignment id from the nested assignment", () => {
    expect(eventColumns(env({ type: "order.assigned", assignment: { assignmentId: "as1", targetAgentId: "w", targetHostId: "h1", bodyHash: "0" } })))
      .toEqual({ ...empty, type: "order.assigned", assignmentId: "as1" });
  });

  it.each([
    ["order.delivered", { agentId: "w", assignmentId: "as1" }, { agentId: "w", assignmentId: "as1" }],
    ["order.acked", { agentId: "w", assignmentId: "as1" }, { agentId: "w", assignmentId: "as1" }],
    ["order.heartbeat", { agentId: "w", assignmentId: "as1" }, { agentId: "w", assignmentId: "as1" }],
    ["order.dispatch-failed", { agentId: "w", assignmentId: "as1", reason: "x" }, { agentId: "w", assignmentId: "as1" }],
    ["order.failed", { agentId: "w", assignmentId: "as1", reason: "x" }, { agentId: "w", assignmentId: "as1" }],
    ["order.failed", { reason: "x" }, { agentId: null, assignmentId: null }],
  ])("%s takes agent and assignment ids", (type, body, want) => {
    expect(eventColumns(env({ type, ...body }))).toEqual({ ...empty, type, ...want });
  });

  it("order.delivered marks a protected identity; other types never do", () => {
    expect(eventColumns(env({ type: "order.delivered", agentId: "w", protectedIdentity: true })).protected).toBe(1);
    expect(eventColumns(env({ type: "order.replied", agentId: "w", text: "x", final: true })).protected).toBeNull();
  });

  it("order.replied carries final/auditOnly/awaitingOwner/source and the text hash", () => {
    expect(eventColumns(env({ type: "order.replied", agentId: "w", assignmentId: "as1", text: "hi", final: true, auditOnly: true, awaitingOwner: true, source: "operator" })))
      .toEqual({ ...empty, type: "order.replied", agentId: "w", assignmentId: "as1", textHash: textHash("hi"), final: 1, finalAnswer: null, auditOnly: 1, awaitingOwner: 1, source: "operator" });
  });

  it("finalAnswer mirrors the view: an auditOnly or awaitingOwner reply is not one", () => {
    expect(eventColumns(env({ type: "order.replied", agentId: "w", text: "hi", final: true })).finalAnswer).toBe(1);
    expect(eventColumns(env({ type: "order.replied", agentId: "w", text: "hi", final: true, auditOnly: true })).finalAnswer).toBeNull();
    expect(eventColumns(env({ type: "order.replied", agentId: "w", text: "hi", final: true, awaitingOwner: true })).finalAnswer).toBeNull();
    expect(eventColumns(env({ type: "order.replied", agentId: "w", text: "hi", final: false })).finalAnswer).toBeNull();
  });

  it("finalAnswer is set for a final-accepted and a final override", () => {
    expect(eventColumns(env({ type: "order.final-accepted", agentId: "w", assignmentId: "a", replyEventId: "r", text: "x" })).finalAnswer).toBe(1);
    expect(eventColumns(env({ type: "order.overridden", targetAgentId: "w", text: "x", final: true })).finalAnswer).toBe(1);
    expect(eventColumns(env({ type: "order.overridden", targetAgentId: "w", text: "x", final: false })).finalAnswer).toBeNull();
  });

  it("order.replied with final:false is 0, not NULL", () => {
    expect(eventColumns(env({ type: "order.replied", agentId: "w", text: "hi", final: false })).final).toBe(0);
  });

  it("order.final-accepted has no final flag of its own (it is always final by view)", () => {
    expect(eventColumns(env({ type: "order.final-accepted", agentId: "w", assignmentId: "as1", replyEventId: "r", text: "hi" })))
      .toEqual({ ...empty, type: "order.final-accepted", agentId: "w", assignmentId: "as1", finalAnswer: 1 });
  });

  it("order.reported hashes its text and keeps the optional source", () => {
    expect(eventColumns(env({ type: "order.reported", agentId: "w", text: "result", source: "operator" })))
      .toEqual({ ...empty, type: "order.reported", agentId: "w", textHash: textHash("result"), source: "operator" });
  });

  it("order.declined keeps agent and assignment, not the reason", () => {
    expect(eventColumns(env({ type: "order.declined", agentId: "w", assignmentId: "as1", reason: "no", unavailable: true })))
      .toEqual({ ...empty, type: "order.declined", agentId: "w", assignmentId: "as1" });
  });

  it("order.overridden carries the target, its final flag and the text hash", () => {
    expect(eventColumns(env({ type: "order.overridden", targetAgentId: "w", text: "op", final: true })))
      .toEqual({ ...empty, type: "order.overridden", targetAgentId: "w", textHash: textHash("op"), final: 1, finalAnswer: 1 });
  });

  it("order.closed carries its status", () => {
    expect(eventColumns(env({ type: "order.closed", status: "done" }))).toEqual({ ...empty, type: "order.closed", status: "done" });
  });

  it("subthread.closed carries the child thread, its status, no agent", () => {
    expect(eventColumns(env({ type: "subthread.closed", childThreadId: "t2", status: "failed", summary: "x" })))
      .toEqual({ ...empty, type: "subthread.closed", childThreadId: "t2", status: "failed" });
  });

  it("order.cancelled has no extracted fact", () => {
    expect(eventColumns(env({ type: "order.cancelled", by: "cli@h1" }))).toEqual({ ...empty, type: "order.cancelled" });
  });

  it("survives a JSON round-trip (nothing depends on a class instance)", () => {
    const original = env({ type: "order.replied", agentId: "w", text: "hi", final: true });
    const copy = JSON.parse(JSON.stringify(original)) as ThreadEnvelope;
    expect(eventColumns(copy)).toEqual(eventColumns(original));
  });

  it("the positional values line up with the column-name list", () => {
    const columns = eventColumns(env({ type: "order.replied", agentId: "w", text: "hi", final: true }));
    const values = eventColumnValues(columns);
    expect(values).toHaveLength(EVENT_COLUMN_NAMES.length);
    expect(values[0]).toBe("order.replied");
    expect(values[EVENT_COLUMN_NAMES.indexOf("agent_id")]).toBe("w");
    expect(values[EVENT_COLUMN_NAMES.indexOf("text_hash")]).toBe(textHash("hi"));
  });

  it("tolerates a malformed event without throwing (a stored legacy row may be partial)", () => {
    expect(() => eventColumns({ ...env({ type: "order.replied" }) })).not.toThrow();
    expect(eventColumns(env({ type: "order.replied" })).agentId).toBeNull();
  });
});