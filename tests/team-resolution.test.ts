import { describe, expect, it } from "vitest";
import type { AgentRecord, TeamRecord } from "@cafe/protocol";
import { liveRosters, resolveDuty, teamScope, type TeamView } from "../packages/daemon/src/teams/resolution.ts";

/**
 * Round 92 (#319 v9 S5b): team name resolution is pure over a snapshot of rosters and agents.
 */
const agent = (name: string, extra: Partial<AgentRecord> = {}): AgentRecord => ({
  agentId: `id-${name}`, name, host: "h", address: `${name}@h`, role: "barista", status: "idle", aliases: [], legacyAliases: [],
  team: "lab", teamChannel: "lab", member: name, ...extra,
}) as AgentRecord;
const loose = (): TeamRecord => ({ team: "lab", host: "h", channel: "lab", members: [], revision: 0 }) as TeamRecord;

function view(saved: Map<string, TeamRecord>, agents: AgentRecord[]): TeamView {
  return { rosters: liveRosters(saved, agents), agents, agent: (id) => agents.find((a) => a.agentId === id), hasOrderRoute: () => true };
}

describe("liveRosters", () => {
  it("does not write live members into the saved loose roster (it is a view)", () => {
    const saved = new Map([["h/lab/lab", loose()]]);
    const first = liveRosters(saved, [agent("dev")]);
    expect(first[0]!.members.map((m) => m.name)).toEqual(["dev"]);
    // The member left: the view no longer lists it, and the saved record was never touched.
    expect(liveRosters(saved, [])[0]!.members).toEqual([]);
    expect(saved.get("h/lab/lab")!.members).toEqual([]);
  });

  it("does not resurrect a tombstone or extend an authoritative roster", () => {
    const saved = new Map<string, TeamRecord>([
      ["h/lab/lab", { ...loose(), authoritative: true, members: [{ name: "lead", duty: "orchestrator", mode: "headless" }] } as TeamRecord],
      ["h/old/old", { ...loose(), team: "old", channel: "old", removed: true } as TeamRecord],
    ]);
    const rosters = liveRosters(saved, [agent("dev"), agent("x", { team: "old", teamChannel: "old" })]);
    expect(rosters.map((t) => [t.team, t.members.map((m) => m.name)])).toEqual([["lab", ["lead"]]]);
  });
});

describe("duty resolution over one snapshot", () => {
  it("resolves a duty in the sender's authoritative team", () => {
    const saved = new Map<string, TeamRecord>([["h/lab/lab", { ...loose(), authoritative: true, members: [{ name: "rev", duty: "reviewer", mode: "headless" }, { name: "me", duty: "orchestrator", mode: "headless" }] } as TeamRecord]]);
    const v = view(saved, [agent("rev", { duty: "reviewer" }), agent("me")]);
    const from = { id: "id-me", address: "me@h", host: "h" };
    const order = { channel: "lab", from } as never;
    expect(teamScope(v, order).team?.team).toBe("lab");
    expect(resolveDuty(v, order, from, "Reviewer")).toEqual({ ids: ["id-rev"] });
    expect(resolveDuty(v, order, from, "tester").failure).toBe("unknown_duty");
  });
});
