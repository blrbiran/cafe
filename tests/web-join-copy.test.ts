import { describe, expect, it } from "vitest";
import { joinCopyPlan } from "../packages/web/src/join.ts";

// #247: one screen used to say "TOKEN and CODE are placeholders, pasting them fails" directly above
// a command the Root had minted with a real token and a real invite. The two claims contradict.
// The copy must follow the state: runnable XOR template, never both.
describe("join block copy follows the state (#247)", () => {
  const cmds = ["cafe connect a:4778 --token t --invite i"];

  it("a minted, complete command is described as runnable and not as a template", () => {
    const plan = joinCopyPlan({ commands: cmds, minted: true });
    expect(plan.runnable).toBe(true);
    expect(plan.template).toBe(false);
  });

  it("a template (not minted) is described as a template", () => {
    const plan = joinCopyPlan({ commands: ["cafe connect a:4778 --token TOKEN"], minted: false });
    expect(plan.runnable).toBe(false);
    expect(plan.template).toBe(true);
  });

  it("minted but still needing an invite is a template, not a runnable command", () => {
    const plan = joinCopyPlan({ commands: ["cafe connect a:4778 --token t --invite <code from cafe host invite>"], minted: true, needsInvite: true });
    expect(plan.runnable).toBe(false);
    expect(plan.template).toBe(true);
  });

  it("warns that several addresses share one one-use invite", () => {
    expect(joinCopyPlan({ commands: ["c1", "c2", "c3"], minted: true }).inviteOneUse).toBe(true);
    expect(joinCopyPlan({ commands: cmds, minted: true }).inviteOneUse).toBe(false);
    // The daemon's flag wins: one invite for several addresses means the warning, even though only
    // the first command carries the code.
    expect(joinCopyPlan({ commands: ["c1", "c2"], minted: true, inviteOneUse: true }).inviteOneUse).toBe(true);
  });
});
