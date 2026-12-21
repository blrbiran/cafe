import { describe, expect, it } from "vitest";
import { CONTEXT_BUDGET, RUN_REPLY_MAX, assistantRunText, classifyModelFailure, clipForContext, composeRunReply, finalAssistantEnding, modelFailureReason, type RunText } from "@cafe/pi-extension";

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

  // #342: a reply that fits the journal's transport bound is stored whole. The old rule kept only
  // the tail of the earlier text and put the omission marker first, so the first characters the
  // member wrote were gone from every reader (journal, cafe_result, cafe thread).
  it("keeps every eligible character when the whole reply fits the journal bound", () => {
    const earlier = Array.from({ length: 11 }, (_, i) => t(`step ${i}: ${"e".repeat(900)}`));
    const final = `FINAL ${"f".repeat(500)} END`;
    const reply = composeRunReply([...earlier, t(final)])!;
    expect(reply).toBe([...earlier.map((x) => x.text), final].join("\n\n"));
    expect(reply.startsWith("step 0:")).toBe(true);
    expect(reply.endsWith(final)).toBe(true);
    expect(reply).not.toContain("not included");
  });

  it("keeps the head of a long receipt and the whole final answer inside the bound", () => {
    const earlier = Array.from({ length: 20 }, (_, i) => t(`step ${i}\n${"e".repeat(900)}`));
    const final = `FINAL ${"f".repeat(1500)} END`;
    const reply = composeRunReply([...earlier, t(final)])!;
    const marker = reply.indexOf("[…");
    // The member's first character is still the reply's first character: the marker follows the
    // kept part, it does not replace the head.
    expect(reply.startsWith("step 0\n")).toBe(true);
    expect(marker).toBeGreaterThan(0);
    expect(reply.indexOf("step 1")).toBeGreaterThan(0);
    expect(reply.indexOf("step 1")).toBeLessThan(marker);
    expect(reply).toMatch(/characters written earlier in this run are not included from this point; the final answer follows/);
    expect(reply.slice(marker + "[…".length)).toMatch(/^\s*\d+ characters/);
    expect(reply.endsWith(final)).toBe(true);
    expect(reply.length).toBeLessThanOrEqual(RUN_REPLY_MAX);
    // The journal keeps the whole text; consumers still keep their smaller preview bound.
    expect(clipForContext(reply, CONTEXT_BUDGET.answer)).toContain("more characters");
  });

  it("keeps a final answer longer than the bound whole and drops only the earlier text", () => {
    const final = `FINAL ${"f".repeat(RUN_REPLY_MAX)} END`;
    expect(composeRunReply([t("evidence line one\nline two"), t(final)])).toBe(final);
  });

  it("does not add a marker to a short reply even when the final text is long", () => {
    const final = "F".repeat(3700);
    expect(composeRunReply([t("evidence line one\nline two"), t(final)])).toBe(`evidence line one\nline two\n\n${final}`);
    const almost = "F".repeat(3_950);
    expect(composeRunReply([t("evidence\nmore"), t(almost)])).toBe(`evidence\nmore\n\n${almost}`);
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

// #347: the run's last assistant message says how it stopped. The decline carries a fixed
// allowlisted category only; raw provider text stays in the worker log.
describe("run failure evidence (#347)", () => {
  it("reads the last assistant message's ending, and a later message replaces an earlier error", () => {
    expect(finalAssistantEnding([
      { role: "assistant", content: [], stopReason: "error", errorMessage: "boom" },
      { role: "assistant", content: [], stopReason: "stop" },
    ])).toEqual({ stopReason: "stop" });
    expect(finalAssistantEnding([{ role: "user", content: "x" }, { role: "assistant", content: [], stopReason: "error", errorMessage: "boom" }]))
      .toEqual({ stopReason: "error", errorMessage: "boom" });
    expect(finalAssistantEnding([])).toBeUndefined();
  });

  it("classifies the failure into fixed categories", () => {
    expect(classifyModelFailure("Cannot find module '/opt/pi/chunk.js'")).toBe("module_load");
    expect(classifyModelFailure("429 Too Many Requests: rate limit exceeded")).toBe("rate_limit");
    expect(classifyModelFailure("401 Unauthorized: invalid api key")).toBe("auth");
    expect(classifyModelFailure("read ECONNRESET")).toBe("network");
    expect(classifyModelFailure("something odd happened")).toBe("unknown");
    expect(classifyModelFailure(undefined)).toBe("unknown");
  });

  it("emits fixed text only, never raw substrings, secrets or private paths", () => {
    const raw = "Cannot find module '/Users/private/repo/pkg/chunk.js' (api_key=sk-live-abcdefgh12345678)";
    const reason = modelFailureReason({ errorMessage: raw });
    expect(reason).toBe("model_error (module load failure); the raw error is in the runtime log");
    expect(reason).not.toContain("Cannot find module");
    expect(reason).not.toContain("/Users/private");
    expect(reason).not.toContain("sk-live");
    expect(reason.length).toBeLessThan(200);
  });

  it("says whether a partial answer was actually posted as an interim reply", () => {
    expect(modelFailureReason({ errorMessage: "read ECONNRESET", partial: { chars: 42, interimStored: true } }))
      .toBe("model_error (network failure reaching the provider) after a partial answer (42 characters, posted as an interim reply); the raw error is in the runtime log");
    expect(modelFailureReason({ errorMessage: "read ECONNRESET", partial: { chars: 42, interimStored: false } }))
      .toContain("could not confirm the interim reply");
  });
});
