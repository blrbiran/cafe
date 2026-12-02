import { describe, expect, it } from "vitest";
import { CONTEXT_BUDGET, assistantRunText, clipForContext, composeRunReply, type RunText } from "@cafe/pi-extension";

// v4-28 (#297): a pi/omp member's reply used to be only the run's last assistant text, so a receipt
// written next to a tool call vanished behind a short closing line.
const t = (text: string, withTool = false, foreign = false): RunText => ({ text, withTool, ...(foreign ? { foreign: true } : {}) });
const PROBE = "PROBE-EVIDENCE-START\ncommand: node --test tests/r78-pluralize.test.js\nPROBE-EVIDENCE-END";

describe("composeRunReply (v4-28)", () => {
  it("is exactly the final text for a one-message run", () => {
    expect(composeRunReply([t("42 widgets")])).toBe("42 widgets");
    expect(composeRunReply([])).toBeUndefined();
  });

  it("keeps the r78 probe evidence written beside a tool call before the closing line", () => {
    expect(composeRunReply([t(PROBE, true), t("PROBE-DONE")])).toBe(`${PROBE}\n\nPROBE-DONE`);
  });

  it("drops a one-line lead-in to a tool call, keeps short text that is not one", () => {
    expect(composeRunReply([t("I'll run the tests now.", true), t("All 28 tests pass.")])).toBe("All 28 tests pass.");
    expect(composeRunReply([t("commit abc123", true), t("Done: commit abc123 on dev.")])).toBe("Done: commit abc123 on dev.");
    expect(composeRunReply([t("Tests: 28/28 green."), t("Done.")])).toBe("Tests: 28/28 green.\n\nDone.");
    // Code or a second line is evidence, not a lead-in.
    expect(composeRunReply([t("ran `npm test`", true), t("Done.")])).toBe("ran `npm test`\n\nDone.");
    const long = `Result on the working tree I committed from: ${"x".repeat(200)}`;
    expect(composeRunReply([t(long, true), t("Done.")])).toBe(`${long}\n\nDone.`);
  });

  it("drops text written for another trigger and repeats of the final or an interim reply", () => {
    expect(composeRunReply([t("Relayed child 01X's result to its parent.\nAll fine there.", false, true), t("Answer.")])).toBe("Answer.");
    expect(composeRunReply([t("Answer."), t("Answer.")])).toBe("Answer.");
    expect(composeRunReply([t("Halfway: parser fixed.\nNext: tests."), t("Done.")], ["Halfway: parser fixed.\nNext: tests."])).toBe("Done.");
  });

  it("bounds the earlier part so the asker's clipped view still holds the whole final text", () => {
    const earlier = Array.from({ length: 6 }, (_, i) => t(`step ${i}\n${"e".repeat(900)}`));
    const final = `FINAL ${"f".repeat(1500)} END`;
    const reply = composeRunReply([...earlier, t(final)])!;
    expect(reply.startsWith("[… ")).toBe(true);
    expect(reply).toMatch(/characters written earlier in this run are not included/);
    expect(reply.endsWith(final)).toBe(true);
    expect(reply).toContain("step 5");
    expect(clipForContext(reply, CONTEXT_BUDGET.answer)).toContain(final);
  });

  it("keeps only a marker and the final text when the final text fills the budget", () => {
    const final = "F".repeat(3700);
    expect(composeRunReply([t("evidence line one\nline two"), t(final)])).toBe(`[… ${"evidence line one\nline two".length} characters written earlier in this run are not included]\n\n${final}`);
  });
});

describe("composeRunReply marker (v4-28 review)", () => {
  it("says nothing about left-out text when the marker would push the final text out of view", () => {
    const final = "F".repeat(3_950);
    expect(composeRunReply([t("evidence\nmore"), t(final)])).toBe(final);
  });
});

describe("assistantRunText (v4-28)", () => {
  it("joins text blocks with a blank line and notes a tool call; ignores thinking", () => {
    expect(assistantRunText({ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: " a " }, { type: "toolCall", name: "bash" }, { type: "text", text: "b" }] }))
      .toEqual({ text: "a\n\nb", withTool: true });
    expect(assistantRunText({ role: "assistant", content: [{ type: "toolCall", name: "bash" }] })).toBeUndefined();
    expect(assistantRunText({ role: "user", content: "x" })).toBeUndefined();
    expect(assistantRunText({ role: "assistant", content: "plain" })).toEqual({ text: "plain", withTool: false });
  });
});
