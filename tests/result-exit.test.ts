import { describe, expect, it } from "vitest";
import { projectTaskStatus, projectThreadTaskStatus } from "@cafe/protocol";
import type { ThreadMeta } from "@cafe/protocol";

// #237/#120/#219: `awaiting_report` had no exit. A front door that wrote the whole result as its
// final reply *after* the child work finished still read `awaiting_report` forever, and a follow-up
// erased the projection. A final reply later than every linked child's close is a report.
const parent = (over: Partial<ThreadMeta> = {}): ThreadMeta => ({
  threadId: "p", orderId: "p1", kind: "order", from: { id: "cli:human", address: "cli@solo", host: "solo" },
  origin: "human", targets: [], status: "done", summary: "task", summaryTurn: 1, createdAt: 0,
  file: "/p", turns: 1, replies: [], declines: [], ...over,
});

const child = (over: Partial<ThreadMeta> = {}): ThreadMeta => ({
  threadId: "c", orderId: "c1", kind: "order", parentThreadId: "p", parentOrderId: "p1",
  from: { id: "agent:dev", address: "dev@solo", host: "solo" }, origin: "agent",
  targets: [], status: "done", summary: "child", summaryTurn: 1, createdAt: 1, closedAt: 100,
  file: "/c", turns: 1, replies: [], declines: [], ...over,
});

describe("a final reply after the work is a report (#237)", () => {
  it("projects done when the parent answered after every child closed", () => {
    expect(projectTaskStatus(parent({ finalReplyAt: 200 }), [child()])).toBe("done");
  });

  it("still waits when the parent answered before the child finished", () => {
    expect(projectTaskStatus(parent({ finalReplyAt: 50 }), [child()])).toBe("awaiting_report");
  });

  it("still waits when there is no final reply at all", () => {
    expect(projectTaskStatus(parent(), [child()])).toBe("awaiting_report");
  });

  it("never fabricates done from a partial child view", () => {
    expect(projectTaskStatus(parent({ finalReplyAt: 200 }), [child()], true)).toBe("unknown");
  });

  it("keeps the old exit: an explicit report is always done", () => {
    expect(projectTaskStatus(parent({ reportedOrderId: "p1" }), [child()])).toBe("done");
  });
});

describe("a follow-up keeps the task view (#219)", () => {
  it("does not erase the task when the latest turn has no child of its own", () => {
    // The follow-up answered a question after the delegated work was reported.
    expect(projectThreadTaskStatus(parent({ reportedOrderId: "p1" }), [child()])).toBe("done");
  });

  it("keeps awaiting_report across a follow-up when nothing conclusive was said", () => {
    expect(projectThreadTaskStatus(parent(), [child()])).toBe("awaiting_report");
  });

  it("does not invent done for a thread that never delegated", () => {
    expect(projectThreadTaskStatus(parent({ finalReplyAt: 200 }), [])).toBeUndefined();
  });

  it("marks a final-answer follow-up done when its earlier work is already closed", () => {
    const followUp = parent({ orderId: "turn-2", finalReplyAt: 200 });
    const earlierChild = child({ parentOrderId: "turn-1", closedAt: 100 });
    expect(projectThreadTaskStatus(followUp, [earlierChild])).toBe("done");
  });

  it("keeps an unanswered follow-up awaiting when earlier work still needs a report", () => {
    const followUp = parent({ orderId: "turn-2" });
    const earlierChild = child({ parentOrderId: "turn-1", closedAt: 100 });
    expect(projectThreadTaskStatus(followUp, [earlierChild])).toBe("awaiting_report");
  });

  it("does not report a partial child page with no visible children as empty work", () => {
    expect(projectThreadTaskStatus(parent({ finalReplyAt: 200 }), [], true)).toBe("unknown");
  });

  it("preserves a failed or cancelled parent through an empty partial child page", () => {
    expect(projectThreadTaskStatus(parent({ status: "failed" }), [], true)).toBe("failed");
    expect(projectThreadTaskStatus(parent({ status: "cancelled" }), [], true)).toBe("cancelled");
  });

  // Review finding: `finalReplyAt` belongs to the LATEST turn, so an unrelated follow-up answered
  // after an earlier turn's child closed must not read as a report on that earlier work when the
  // latest turn itself delegated work.
  it("keeps awaiting_report when the latest turn's own child closed after its answer", () => {
    const p = { ...parent({ orderId: "turn-2", finalReplyAt: 120 }) };
    const latestChild = child({ threadId: "c2", orderId: "c2", parentOrderId: "turn-2", closedAt: 150 });
    expect(projectThreadTaskStatus(p, [child({ parentOrderId: "turn-1", closedAt: 100 }), latestChild])).toBe("awaiting_report");
  });

  it("does not change exact-order projection behavior for an unrelated turn", () => {
    const latest = parent({ orderId: "turn-2", finalReplyAt: 200 });
    const earlierChild = child({ parentOrderId: "turn-1", closedAt: 100 });
    expect(projectTaskStatus(latest, [earlierChild])).toBeUndefined();
  });
});