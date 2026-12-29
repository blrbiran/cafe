import { describe, expect, it } from "vitest";
import type { AgentRecord } from "@cafe/protocol";
import { groupAgents, inAgentRail } from "../packages/web/src/agents.ts";
import { memberLabel } from "../packages/web/src/display.ts";
import { askerOf, partyLabel, whoAddress } from "../packages/web/src/outcome.ts";
import { dictFor } from "../packages/web/src/i18n.ts";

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
    expect(memberLabel(member)).toBe("dev · developer · teamlab");
    expect(whoAddress("a1", { a1: member })).toBe("dev · developer · teamlab");
  });

  it("falls back to the Address for a non-roster agent and to the meta copy when unknown", () => {
    const plain = agent({ agentId: "a2", name: "billing", address: "billing@desk" });
    expect(whoAddress("a2", { a2: plain })).toBe("billing@desk");
    const meta = { replies: [{ agentId: "missing", address: "x@solo", text: "hi", at: 5 }], declines: [] } as never;
    expect(whoAddress("missing", {}, meta)).toBe("x@solo");
  });
});

// #126 (remaining): the Thread detail printed raw `from.address` / `reply.address` in several
// places (participants, sub-Thread replies, clarifications, linked results, "received from"), so a
// roster member still showed as `dev#1@host`. Every party goes through one label.
describe("party labels in a Thread (#126)", () => {
  const member = agent({ agentId: "m1", name: "dev", address: "dev#1@U-V6DYPJ6V-0002", duty: "developer", member: "dev", team: "teamlab", teamChannel: "lab" });
  it("labels a member by id or by its address, never with #n@host", () => {
    expect(partyLabel({ id: "m1", address: "dev#1@U-V6DYPJ6V-0002" }, { m1: member })).toBe("dev · developer · teamlab");
    expect(partyLabel({ address: "dev#1@U-V6DYPJ6V-0002" }, { m1: member })).toBe("dev · developer · teamlab");
  });
  it("keeps an unknown party's address, without the instance number", () => {
    expect(partyLabel({ address: "discord:bob@root" }, {})).toBe("discord:bob@root");
    expect(partyLabel({ address: "dev#1@U-V6DYPJ6V-0002" }, {})).toBe("dev@U-V6DYPJ6V-0002");
    const meta = { replies: [{ agentId: "gone", address: "dev#2@solo", text: "hi", at: 5 }], declines: [] } as never;
    expect(whoAddress("gone", {}, meta)).toBe("dev@solo");
  });
  it("names a relaying member by its label", () => {
    const asker = askerOf(dictFor("en"), { from: { address: "x@h" }, origin: "agent", via: { address: "dev#1@U-V6DYPJ6V-0002" } }, false, { m1: member });
    expect(asker.who).toBe("dev · developer · teamlab");
  });
});

// #126 criterion 2 (r48): a member that disconnects is removed from the registry, so a team whose
// members are all offline vanished from the rail and from the Teams count. The roster (`/api/teams`)
// is authoritative: an offline team keeps its row as `0/total`.
describe("offline teams stay in the rail (#126)", () => {
  const view = (over: Record<string, unknown> = {}) => ({
    team: "lab", host: "h", channel: "lab", online: 0, total: 4, openThreads: 0,
    roster: [
      { name: "orch", duty: "orchestrator", mode: "headless", dir: "." },
      { name: "dev", duty: "developer", mode: "headless", dir: "d" },
      { name: "rev", duty: "reviewer", mode: "headless", dir: "r" },
      { name: "mon", duty: "monitor", mode: "headless", dir: "l", observer: true },
    ],
    ...over,
  });

  it("adds a team with no registered member as an empty group with the roster's total and duties", () => {
    const groups = groupAgents([agent({ agentId: "3", name: "solo", address: "solo@h" })], [view()] as never);
    const team = groups.find((g) => g.kind === "team");
    expect(team).toMatchObject({ kind: "team", team: "lab", channel: "lab", host: "h", total: 4, members: [] });
    expect(team && team.kind === "team" ? team.duties : []).toEqual(["orchestrator", "developer", "reviewer", "monitor"]);
  });

  it("takes the roster total when only some members are registered", () => {
    const groups = groupAgents([agent({ agentId: "1", name: "orch", member: "orch", team: "lab", teamChannel: "lab", duty: "orchestrator" })], [view({ online: 1 })] as never);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ kind: "team", total: 4 });
    expect(groups[0]!.members).toHaveLength(1);
  });

  it.each([
    ["all background members stopped here", "h", ["stopped", "stopped"], false, false],
    ["ordinary offline", "h", ["running", "starting"], false, true],
    ["launch failed", "h", ["stopped", "failed"], false, true],
    ["safety hold", "h", ["stopped", "held"], false, true],
    ["unknown", "h", ["stopped", undefined], false, true],
    ["remote", "another-host", ["stopped", "stopped"], false, true],
    ["online TUI", "h", ["stopped", "stopped"], true, true],
  ] as const)("accounts for %s in the live rail", (_case, host, run, online, visible) => {
    const roster = view().roster.slice(0, 2).map((member, i) => ({ ...member, run: run[i] }));
    const members = online ? [agent({ name: "terminal", member: "terminal", team: "lab", teamChannel: "lab" })] : [];
    const [group] = groupAgents(members, [view({ host, roster })] as never);
    expect(inAgentRail(group!, "h")).toBe(visible);
  });

  it("keeps today's grouping when no roster is known", () => {
    const groups = groupAgents([agent({ agentId: "1", name: "orch", member: "orch", team: "lab", teamChannel: "lab" })]);
    expect(groups[0]).toMatchObject({ kind: "team", total: 1 });
  });
});
