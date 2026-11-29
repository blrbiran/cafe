import { describe, expect, it } from "vitest";
import type { AgentRecord } from "@cafe/protocol";
import { groupAgents } from "../packages/web/src/agents.ts";

// #126: Agents listed every team member flat, so a 4-person team looked like four unrelated agents.
// A team's members are one row; the details stay one click away.
const agent = (over: Partial<AgentRecord>): AgentRecord => ({
  agentId: "a", name: "a", address: "a@h", host: "h", role: "barista", description: "", tags: [], scope: [],
  concurrency: 1, mode: "tui", status: "idle", registeredAt: 1, lastSeenAt: 1, aliases: [], legacyAliases: [], ...over,
} as AgentRecord);

describe("team-aware Agents grouping (#126)", () => {
  it("collapses a team's members into one group", () => {
    const groups = groupAgents([
      agent({ agentId: "1", name: "orch", member: "orch", team: "lab", teamChannel: "lab" }),
      agent({ agentId: "2", name: "dev", member: "dev", team: "lab", teamChannel: "lab" }),
      agent({ agentId: "3", name: "solo", address: "solo@h" }),
    ]);
    const teams = groups.filter((g) => g.kind === "team");
    const singles = groups.filter((g) => g.kind === "agent");
    expect(teams).toHaveLength(1);
    expect(teams[0]!.members).toHaveLength(2);
    expect(singles.map((g) => g.members[0]!.name)).toEqual(["solo"]);
  });

  it("keeps looser agents with the same team but no member name separate", () => {
    const groups = groupAgents([
      agent({ agentId: "1", name: "a", address: "a@h" }),
      agent({ agentId: "2", name: "a", address: "a#2@h" }),
    ]);
    expect(groups).toHaveLength(2);
  });
});