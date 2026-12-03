import { describe, expect, it } from "vitest";
import { renderTeamPlaybook, type TeamRosterEntry } from "@cafe/protocol";

// #123/#127: an observer's playbook was the ordinary member text ("Do the work in this Order"), so
// mon believed it should take Orders, run work itself and reply — the opposite of its role. An
// observer is told it never takes an Order, how it learns (digest + pull) and when to speak up.
const roster: TeamRosterEntry[] = [
  { name: "orch", duty: "orchestrator", online: true },
  { name: "dev", duty: "developer", online: true },
  { name: "mon", duty: "monitor", observer: true, online: true },
];

describe("observer playbook (#123)", () => {
  it("does not tell an observer to do the work in the Order", () => {
    const text = renderTeamPlaybook({ team: "lab", channel: "lab", self: { name: "mon", duty: "monitor", observer: true, online: true }, orchestrator: "orch", roster });
    expect(text).not.toContain("Do the work in this Order");
    expect(text).toContain("never");
  });

  it("tells an observer how it learns and when to report", () => {
    const text = renderTeamPlaybook({ team: "lab", channel: "lab", self: { name: "mon", duty: "monitor", observer: true, online: true }, orchestrator: "orch", roster });
    expect(text.toLowerCase()).toContain("digest");
    expect(text).toContain("cafe_result({ threadId, orderId })");
    expect(renderTeamPlaybook({ team: "lab", channel: "lab", self: roster[2]!, orchestrator: "orch", roster, runtime: "claude" }))
      .toContain("cafe thread <threadId> --order <orderId>");
    expect(text.toLowerCase()).toMatch(/do not take .*fix|not take over/);
  });

  it("still gives an ordinary member the member text", () => {
    const text = renderTeamPlaybook({ team: "lab", channel: "lab", self: { name: "dev", duty: "developer", online: true }, orchestrator: "orch", roster });
    expect(text).toContain("Do the work in this Order");
  });
});