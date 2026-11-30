import { describe, expect, it } from "vitest";
import type { TeamContext, TeamRosterUpdate } from "@cafe/protocol";
import { describeRosterChange } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";

// #115/#116: when the orchestrator moves, the client rebuilt the playbook from the OLD self.duty and
// matched the front door with a bare `duty === "orchestrator"`. A demoted front door kept the
// orchestrator instructions, an ad-hoc "Orchestrator" was not recognised, and the roster note never
// named the new front door.
const apply = (client: CafeClient, update: TeamRosterUpdate) =>
  (client as unknown as { onRosterUpdate(u: TeamRosterUpdate): void }).onRosterUpdate(update);

const base = (selfDuty: string): TeamContext => ({
  team: "shop",
  channel: "shop",
  revision: 1,
  self: { name: "a", duty: selfDuty, mode: "tui" },
  orchestrator: "a",
  roster: [
    { name: "a", duty: selfDuty, online: true },
    { name: "dev", duty: "developer", online: true },
  ],
  playbook: "old",
});

const update = (members: TeamContext["roster"], revision = 2): TeamRosterUpdate => ({
  team: "shop",
  channel: "shop",
  revision,
  members,
  change: { added: [], removed: [], updated: ["a", "dev"] },
});

describe("orchestrator handover (#115/#116)", () => {
  it("moves the orchestrator block to the new front door and demotes the old one", () => {
    const demoted = new CafeClient({ daemon: "127.0.0.1:1" });
    (demoted as unknown as { setTeamContext(ctx?: TeamContext): void }).setTeamContext(base("orchestrator"));
    apply(demoted, update([{ name: "a", duty: "developer", online: true }, { name: "dev", duty: "orchestrator", online: true }]));
    // `a` is the client here: it was the front door and is now a developer.
    expect(demoted.teamContext?.orchestrator).toBe("dev");
    expect(demoted.teamContext?.playbook).toContain("Your job as a member");
    expect(demoted.teamContext?.playbook).not.toContain("Your job as orchestrator");

    const promoted = new CafeClient({ daemon: "127.0.0.1:1" });
    const asDev: TeamContext = { ...base("developer"), self: { name: "dev", duty: "developer", mode: "tui" }, orchestrator: "a" };
    (promoted as unknown as { setTeamContext(ctx?: TeamContext): void }).setTeamContext(asDev);
    apply(promoted, update([{ name: "a", duty: "developer", online: true }, { name: "dev", duty: "orchestrator", online: true }]));
    expect(promoted.teamContext?.orchestrator).toBe("dev");
    expect(promoted.teamContext?.playbook).toContain("Your job as orchestrator");
  });

  it("recognises an ad-hoc 'Orchestrator' duty in any case", () => {
    const client = new CafeClient({ daemon: "127.0.0.1:1" });
    (client as unknown as { setTeamContext(ctx?: TeamContext): void }).setTeamContext(base("developer"));
    apply(client, update([{ name: "a", duty: "developer", online: true }, { name: "dev", duty: " Orchestrator ", online: true }]));
    expect(client.teamContext?.orchestrator).toBe("dev");
  });

  it("names the new front door in the roster note (#115)", () => {
    // After a→dev handover, the compact note that reaches every member must say who the front door
    // now is, not only "~a, ~dev" — otherwise a demoted member keeps reporting to the old one.
    const note = describeRosterChange({
      team: "shop",
      channel: "shop",
      revision: 2,
      members: [
        { name: "a", duty: "developer", online: true },
        { name: "dev", duty: "orchestrator", online: true, frontDoor: true },
      ],
      change: { added: [], removed: [], updated: ["a", "dev"] },
    });
    expect(note).toContain("The front door is dev.");
    expect(note).toContain("~a, ~dev");
  });

  it("keeps the short note when the front door is unchanged (#115)", () => {
    const note = describeRosterChange({
      team: "shop",
      channel: "shop",
      revision: 3,
      members: [
        { name: "a", duty: "orchestrator", online: true, frontDoor: true },
        { name: "qa", duty: "tester", online: false },
      ],
      change: { added: ["qa"], removed: [], updated: [] },
    });
    expect(note).toContain("+qa");
    expect(note).toContain("The front door is a.");
  });
});