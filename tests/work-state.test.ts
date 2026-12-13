import { describe, expect, it } from "vitest";
import type { AgentRecord } from "@cafe/protocol";
import { projectWorkState } from "@cafe/protocol/work-state";

/** E2 (#293): one interpretation of a live Agent record; the views must not each guess. */
function agent(over: Partial<AgentRecord> = {}): Pick<AgentRecord, "status" | "activeOrders" | "activeThreadId" | "activeOrderId" | "waitingFor"> {
  return { status: "idle", ...over };
}

const bound = { kind: "select" as const, title: "Pick A or B", since: 1000, threadId: "T1", orderId: "O1" };
const thread = { threadId: "T1", orderId: "O1", open: true };

describe("projectWorkState", () => {
  it("reports idle with no work and no prompt", () => {
    expect(projectWorkState(agent())).toEqual({ kind: "idle" });
  });

  it("reports working for a busy member without a bound prompt", () => {
    expect(projectWorkState(agent({ status: "busy", activeOrders: [{ threadId: "T1", orderId: "O1" }] }))).toEqual({
      kind: "working", threadId: "T1", orderId: "O1",
    });
  });

  it("reports waiting-input when the dialog is bound to the open Order", () => {
    expect(projectWorkState(agent({ status: "busy", waitingFor: bound, activeOrders: [{ threadId: "T1", orderId: "O1" }] }), thread)).toEqual({
      kind: "waiting-input", waiting: bound, threadId: "T1", orderId: "O1",
    });
  });

  it("keeps an unbound prompt as working, with the session-level signal attached", () => {
    const unbound = { kind: "confirm" as const, title: "Overwrite?", since: 5 };
    expect(projectWorkState(agent({ status: "busy", waitingFor: unbound }))).toEqual({
      kind: "working", unboundPrompt: unbound,
    });
  });

  it("never attributes a dialog on another Order to the viewed one", () => {
    const other = { kind: "select" as const, since: 1, threadId: "T2", orderId: "O2" };
    expect(projectWorkState(agent({ status: "busy", waitingFor: other, activeOrders: [{ threadId: "T1", orderId: "O1" }] }), thread)).toEqual({
      kind: "working", threadId: "T1", orderId: "O1",
    });
  });

  it("marks a live wait on a closed Thread stale and drops the IDs", () => {
    expect(projectWorkState(agent({ status: "busy", waitingFor: bound, activeOrders: [{ threadId: "T1", orderId: "O1" }] }), { ...thread, open: false })).toEqual({
      kind: "stale", claim: "waiting-input",
    });
  });

  it("marks a live busy record on a closed Thread stale", () => {
    expect(projectWorkState(agent({ status: "busy", activeOrders: [{ threadId: "T1", orderId: "O1" }] }), { ...thread, open: false })).toEqual({
      kind: "stale", claim: "working",
    });
  });

  it("treats an authoritative empty activeOrders as no work", () => {
    expect(projectWorkState(agent({ status: "busy", activeOrders: [] }))).toEqual({ kind: "working" });
  });

  it("does not use stale legacy IDs when the active array is empty", () => {
    const state = agent({ status: "busy", activeOrders: [], activeThreadId: "T1", activeOrderId: "O1", waitingFor: bound });
    expect(projectWorkState(state, thread)).toEqual({ kind: "working" });
  });

  it("falls back to activeThreadId/activeOrderId when activeOrders is absent", () => {
    expect(projectWorkState(agent({ status: "busy", activeThreadId: "T1", activeOrderId: "O1" }))).toEqual({
      kind: "working", threadId: "T1", orderId: "O1",
    });
  });

  it("ignores a dialog report while offline", () => {
    expect(projectWorkState(agent({ status: "offline", waitingFor: bound }))).toEqual({ kind: "idle" });
  });
});
