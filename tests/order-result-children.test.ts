import { describe, expect, it } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { childFacts, CHILD_FACTS_LIMIT } from "../packages/daemon/src/domain/order-result.ts";

/** E4 (#350): the exact result names linked children, and unresolved ones survive the cap. */
const child = (id: string, over: Partial<ThreadMeta> = {}): ThreadMeta => ({
  threadId: `T-${id}`, orderId: `O-${id}`, parentThreadId: "P", parentOrderId: "OP",
  file: `/tmp/${id}.jsonl`, createdAt: 1, from: { id: "orch", address: "orch@h", host: "h" },
  kind: "order", status: "done", targets: [], turns: 1, summary: id, summaryTurn: 1, replies: [], declines: [],
  ...over,
});

describe("childFacts", () => {
  it("classifies failed, silent, open, replied and reported children", () => {
    const { children } = childFacts([
      child("f", { status: "failed" }),
      child("s"),
      child("o", { status: "working" }),
      child("r", { replies: [{ agentId: "dev", text: "ok", at: 2 }] }),
      child("p", { reportedOrderId: "O-p" }),
    ], "P", "OP");
    expect(children.map((c) => c.outcome)).toEqual(["failed", "silent", "open", "replied", "reported"]);
  });

  it("keeps a failed child visible past the cap of completed children", () => {
    const many = Array.from({ length: CHILD_FACTS_LIMIT + 5 }, (_, i) =>
      child(String(i), { replies: [{ agentId: "dev", text: "ok", at: 2 }] }));
    const failedAtEnd = child("late", { status: "failed" });
    const { children, partial } = childFacts([...many, failedAtEnd], "P", "OP");
    expect(children).toHaveLength(CHILD_FACTS_LIMIT);
    expect(children[0]!.outcome).toBe("failed");
    expect(children[0]).toMatchObject({ threadId: "T-late", orderId: "O-late" });
    expect(partial).toBe(true);
  });

  it("retains a report received after a failed close and protects failures from cancelled entries", () => {
    const cancelled = Array.from({ length: CHILD_FACTS_LIMIT + 1 }, (_, index) => child(String(index), { status: "cancelled" }));
    const { children } = childFacts([
      ...cancelled,
      child("failed", { status: "failed" }),
    ], "P", "OP");
    expect(children[0]).toMatchObject({ orderId: "O-failed", outcome: "failed" });
    const lateReport = child("late-report", { status: "failed", reportedOrderId: "O-late-report" });
    expect(childFacts([lateReport], "P", "OP").children).toEqual([
      { threadId: "T-late-report", orderId: "O-late-report", status: "failed", outcome: "reported" },
    ]);
  });

  it("ignores children of another Order and a single-turn clarification", () => {
    const { children } = childFacts([
      child("a", { parentOrderId: "OTHER" }),
      child("c", { clarification: { orderId: "OC", question: "?", state: "awaiting" }, turns: 1 }),
      child("b"),
    ], "P", "OP");
    expect(children.map((c) => c.threadId)).toEqual(["T-b"]);
  });
});
