import { describe, expect, it } from "vitest";
import { codexActed, codexErrorKind, stoppedReason, transientError } from "../packages/cli/src/bridge/failure.ts";

// Round 162: one wording for a member's failed turn, one table of passing error classes per runtime.
describe("member failure", () => {
  it("reads Codex's error class from a string or a one-key object; `other` says nothing", () => {
    expect(codexErrorKind("modelNotFound")).toBe("modelNotFound");
    expect(codexErrorKind({ httpConnectionFailed: { httpStatusCode: 502 } })).toBe("httpConnectionFailed");
    expect(codexErrorKind("other")).toBeUndefined();
    expect(codexErrorKind(null)).toBeUndefined();
  });

  it("only messages, reasoning and plans mean nothing was done; any other item, known or not, may have acted", () => {
    expect(codexActed(["userMessage", "reasoning", "agentMessage", "plan", "hookPrompt", "contextCompaction"])).toBe(false);
    expect(codexActed(["userMessage", "commandExecution"])).toBe(true);
    expect(codexActed(["userMessage", "someItemALaterCodexAdds"])).toBe(true);
  });

  it("says who can fix it: passing classes clear on their own; others need the terminal or the setup", () => {
    expect(transientError("claude", "overloaded")).toBe(true);
    expect(transientError("codex", "serverOverloaded")).toBe(true);
    expect(transientError("codex", "modelNotFound")).toBe(false);
    expect(stoppedReason({ kind: "model_not_found", api: true, shown: "Run /model", terminal: true })).toBe(
      "its session stopped with an API error (model_not_found) that needs someone at its terminal; it last showed: Run /model",
    );
    expect(stoppedReason({ kind: "usageLimitExceeded", terminal: false })).toBe("its session stopped with an error (usageLimitExceeded) that needs a person to fix its setup");
    expect(stoppedReason({ terminal: false })).toBe("its session stopped with an error (no message; see its log)");
    expect(stoppedReason({ kind: "rateLimitExceeded", transient: true, shown: "x".repeat(300), terminal: true })).toMatch(/may clear on its own; it last showed: x{239}…$/);
  });
});
