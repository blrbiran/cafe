import { describe, expect, it } from "vitest";
import { threadOutcome } from "../packages/cli/src/team-status.ts";

describe("threadOutcome (#234)", () => {
  it("shows terminal Thread counts when present", () => {
    expect(threadOutcome({ failedThreads: 2, doneThreads: 5 })).toBe(", 2 failed, 5 done");
  });
  it("omits the clause when nothing has finished", () => {
    expect(threadOutcome({})).toBe("");
    expect(threadOutcome({ failedThreads: 0, doneThreads: 0 })).toBe("");
  });
});