import { describe, expect, it } from "vitest";
import { formatThreadRow, openQuestionsLine } from "../packages/cli/src/thread-row.ts";

// #143: a notice is fire-and-forget. The Web shows it as "notice sent", but `cafe threads` printed a
// bare status, so a delivered notice read like an ordinary failed conversation.
const row = (over: Record<string, unknown> = {}) => ({
  threadId: "T1", status: "done", kind: "notice", createdAt: 1, from: { address: "cli@h" }, targets: [], summary: "deploy finished", ...over,
});

describe("cafe threads row (#143)", () => {
  it("marks a notice as a notice, not as an unanswered question", () => {
    expect(formatThreadRow(row() as never, new Map())).toContain("notice");
  });

  it.each([
    [{ state: "awaiting" }, "needs your answer"],
    [{ state: "accepted" }, "answer accepted"],
    [{ state: "expired", expiredReason: "parent_cancelled" }, "withdrawn"],
    [{ state: "expired", expiredReason: "parent_deleted" }, "parent record was deleted"],
  ])("shows the projected clarification outcome (%j)", (clarification, label) => {
    const item = row({ kind: "order", turns: 1, clarification: { question: "Which build?", ...clarification } });
    expect(formatThreadRow(item as never, new Map())).toContain(label);
  });

  // #397: a finished parent with a linked question waiting for this person no longer reads "done".
  it("labels a parent whose linked question waits for the person's answer", () => {
    const parent = row({ kind: "order", openQuestions: 2 });
    expect(formatThreadRow(parent as never, new Map())).toContain("needs your answer");
    expect(openQuestionsLine(parent as never)).toBe("2 questions need your answer: cafe thread T1 --children");
    expect(openQuestionsLine(row({ kind: "order" }) as never)).toBeUndefined();
  });

  it("leaves an ordinary conversation unchanged", () => {
    const line = formatThreadRow(row({ kind: "order" }) as never, new Map());
    expect(line).not.toContain("notice");
    expect(line).toContain("done");
  });
});