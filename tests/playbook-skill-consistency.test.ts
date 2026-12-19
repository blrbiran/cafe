import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderTeamPlaybook } from "@cafe/protocol";

// #245: `skills/cafe/SKILL.md` is what a skill-following agent reads, and `renderTeamPlaybook()` is
// what a registered member actually receives. They said opposite things about observers (SKILL:
// "never routed to, never ack"; playbook: "acknowledge and reply to directly addressed Orders"), and
// nothing caught the drift. This test pins the shared sentence so editing one side alone fails.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const skill = readFileSync(join(repo, "skills/cafe/references/teams.md"), "utf8");

function observerPlaybook(): string {
  return renderTeamPlaybook({
    team: "lab",
    channel: "lab",
    self: { name: "mon", duty: "monitor", online: true, observer: true },
    orchestrator: "orch",
    roster: [
      { name: "orch", duty: "orchestrator", online: true },
      { name: "mon", duty: "monitor", online: true },
    ],
  });
}

describe("team playbook and skill agree on the observer rule (#245)", () => {
  it("the runtime playbook tells an observer it is excluded from routing but must answer direct Orders", () => {
    const text = observerPlaybook();
    expect(text).toContain("Normal routing excludes you. Acknowledge and reply to directly addressed Orders.");
    expect(text).not.toMatch(/never routed to/i);
    expect(text).not.toMatch(/never ack/i);
  });

  it("the skill describes the same rule", () => {
    const tail = skill.slice(skill.indexOf("observer: true"));
    const para = tail.slice(0, tail.indexOf("\n\n"));
    expect(para).toMatch(/excluded from normal routing/i);
    expect(para).toMatch(/acknowledge and answer/i);
    expect(para).not.toMatch(/never routed to/i);
    expect(para).not.toMatch(/never ack/i);
  });

  it("both name the same observable behaviour for a direct Order", () => {
    // The sentence fragments below are the contract; changing one side alone breaks this.
    expect(observerPlaybook()).toMatch(/Acknowledge and reply to directly addressed Orders/);
    expect(skill).toMatch(/acknowledge and answer that Order/i);
  });
});