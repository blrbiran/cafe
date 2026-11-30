import { describe, expect, it } from "vitest";
import type { AgentRecord } from "@cafe/protocol";
import { groupAgents } from "../packages/web/src/agents.ts";
import { memberLabel } from "../packages/web/src/display.ts";
import { whoAddress } from "../packages/web/src/outcome.ts";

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
describe("participant labels (#126)", () => {
  it("shows a roster member as duty · team, never an address", () => {
    const member = agent({ agentId: "a1", name: "dev", address: "dev#1@solo", duty: "developer", member: "dev", team: "teamlab", teamChannel: "lab" });
    expect(memberLabel(member)).toBe("developer · teamlab");
    expect(whoAddress("a1", { a1: member })).toBe("developer · teamlab");
  });

  it("falls back to the Address for a non-roster agent and to the meta copy when unknown", () => {
    const plain = agent({ agentId: "a2", name: "billing", address: "billing@desk" });
    expect(whoAddress("a2", { a2: plain })).toBe("billing@desk");
    const meta = agent({ threadId: "t", orderId: "o" }) as never;
    expect(whoAddress("missing", {}, { ...meta, replies: [{ agentId: "missing", address: "x@solo", text: "hi", at: 5 }], declines: [] } as never)).toBe("x@solo");
  });
});
