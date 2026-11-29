import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { dictFor } from "../packages/web/src/i18n.ts";

// #201: the "Linked tasks" card shared the i18n key `clarifications` with the clarification card,
// so the two could not be worded differently, and a 160-char child summary looked like a conclusion.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const conversation = readFileSync(join(repo, "packages/web/src/pages/Conversation.tsx"), "utf8");

describe("linked-task wording (#201)", () => {
  it("has its own heading, not the clarification key", () => {
    expect(dictFor("zh").linkedTasks(2)).toBe("子任务（2）");
    expect(dictFor("en").linkedTasks(2)).toBe("Linked tasks (2)");
    expect(conversation).toContain("t.linkedTasks(children.length)");
    expect(conversation).not.toContain("t.clarifications(children.length)");
  });

  it("says a linked card is a summary, not the conclusion", () => {
    expect(dictFor("zh").linkedTaskSummaryNote).toContain("摘要");
    expect(dictFor("en").linkedTaskSummaryNote.toLowerCase()).toContain("summary");
    expect(conversation).toContain("t.linkedTaskSummaryNote");
  });
});