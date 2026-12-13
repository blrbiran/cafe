import { describe, expect, it } from "vitest";
import { renderTeamPlaybook } from "@cafe/protocol";

const roster = [
  { name: "orch", duty: "orchestrator", online: true, frontDoor: true },
  { name: "dev", duty: "developer", online: true },
  { name: "mon", duty: "monitor", online: true, observer: true },
];
const play = (self: (typeof roster)[number] & { access?: "read-only" | "write" }) =>
  renderTeamPlaybook({ team: "lab", channel: "lab", self, orchestrator: "orch", roster });

// #127: a member generalized one failed sample into a wrong root cause, with nothing to check it by.
// #128 (owner decision 2026-12-01): an observer may record what it found in the issue ledger itself —
// but only when its roster entry grants write access; a read-only observer still reports to the front door.
describe("playbook boundaries (#127, #128)", () => {
  it("asks a member to back a cause with the command and its raw output", () => {
    const text = play(roster[1]!);
    expect(text).toMatch(/command you ran and its raw output/);
    expect(text).toMatch(/one sample is not a pattern/i);
  });

  it("lets a write-access observer record findings in the ledger, and keeps a read-only one reporting", () => {
    const writer = play({ ...roster[2]!, access: "write" });
    expect(writer).toMatch(/issue ledger/);
    expect(writer).toMatch(/do not edit code/i);
    const reader = play(roster[2]!);
    expect(reader).not.toMatch(/issue ledger/);
    expect(reader).toMatch(/When asked for a review, return one summary with your evidence references and coverage limits/);
  });

  // #176: "unless it is small" could not be decided by the model nor checked by a person.
  it("gives the front door a decidable rule for doing work itself", () => {
    const text = play(roster[0]!);
    expect(text).not.toMatch(/unless it is small/);
    expect(text).toMatch(/Answer yourself only when it needs no file changes and no commands beyond reading/);
    expect(text).toMatch(/if no member fits, say so in your reply/);
  });

  // #124: cafe never runs git, so the place of a change has to be said.
  it("asks for the branch and commit, and leaves merging to the person", () => {
    expect(play(roster[1]!)).toMatch(/name the branch and the commit/);
    expect(play(roster[0]!)).toMatch(/merging stays with the person/);
  });

  // r48 (owner chose option b): a read-only reviewer had no shell, so "tests pass" rested on the
  // developer's word. A reviewer now runs the tests itself on the exact commit, in its own directory.
  it("asks a reviewer to run the tests itself on the exact commit, without committing", () => {
    const text = play(roster[1]!);
    expect(text).toMatch(/When you review a change, check out the exact commit in your own directory \(git checkout --detach <commit>\) and run its tests yourself/);
    expect(text).toMatch(/Do not commit in a review/);
    expect(text).toMatch(/If you cannot run them, say so plainly/);
  });

  it("asks for the test command and its raw output whenever tests are said to pass", () => {
    expect(play(roster[1]!)).toMatch(/When you say tests pass, paste the command and the last lines of its raw output/);
  });

  it("asks the front door to name the branch and commit when it assigns a review", () => {
    expect(play(roster[0]!)).toMatch(/When you assign a review, name the branch and the commit to review/);
  });

  // r48 live run: after the monitor reported two failed requests from a person, the front door resent
  // both on its own — a second review and a second test run nobody asked for.
  it("tells the front door not to redo another asker's failed request", () => {
    expect(play(roster[0]!)).toMatch(/A failed request you did not receive is the asker's: do not resend or redo it/);
  });

  // v4-22 (r48 live run B): the front door wrote a delegated result as plain text in the wake turn,
  // and an Agent that asked never got it; the playbook said "human Order" and "the person".
  it("tells the front door how a result reaches whoever asked", () => {
    const text = play(roster[0]!);
    expect(text).toMatch(/Text you write after a delegated task finishes reaches nobody unless you send it with cafe_reply/);
    expect(text).toMatch(/Report to whoever asked you \(a person or an Agent\)/);
    expect(text).not.toMatch(/human Order/);
  });

  // v4-21 (#271): interims are cheap to show and expensive to read; ask for fewer.
  it("asks for an interim only when the plan changes or something blocks", () => {
    expect(play(roster[0]!)).toMatch(/Send an interim only when the plan changes or something blocks/);
  });
});
