import { describe, expect, it } from "vitest";
import type { AgentRecord, TeamRecord } from "@cafe/protocol";
import { agentsByMember } from "../packages/daemon/src/teams/resolution.ts";
import { rosterKey } from "../packages/daemon/src/teams/roster-store.ts";

/**
 * User decision 2026-12-08: prove the team join equivalent before collapsing it (#319 v6 P3 G2).
 * The oracle is the code `teams()` and `rosterEntries()` used to run per roster and member:
 * filter the registry to the roster, then `find` the first agent whose member-or-name matches.
 */
function rng(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
}
const pick = <T,>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

function oracle(rec: TeamRecord, agents: readonly AgentRecord[], member: string): AgentRecord | undefined {
  return agents.filter((r) => r.host === rec.host && r.team === rec.team && r.teamChannel === rec.channel)
    .find((r) => (r.member ?? r.name) === member);
}

describe("team member join equivalence (G2)", () => {
  it("matches the per-roster filter+find for 500 random registries", () => {
    const hosts = ["h1", "h2", "h3"], teams = ["dev", "ops", ""], channels = ["dev", "ops", "default"], names = ["a", "b", "c", "d"];
    for (let seed = 1; seed <= 500; seed++) {
      const r = rng(seed);
      const agents: AgentRecord[] = Array.from({ length: Math.floor(r() * 25) }, (_, i) => {
        const team = pick(r, teams);
        return {
          agentId: `x${i}`, name: pick(r, names), host: pick(r, hosts),
          ...(team ? { team } : {}),
          ...(r() < 0.85 ? { teamChannel: pick(r, channels) } : {}),
          ...(r() < 0.4 ? { member: pick(r, names) } : {}),
          status: r() < 0.3 ? "offline" : "idle",
        } as unknown as AgentRecord;
      });
      const index = agentsByMember(agents);
      for (const host of hosts) for (const team of teams.filter(Boolean)) for (const channel of channels) {
        const rec = { host, team, channel, members: names.map((name) => ({ name })) } as unknown as TeamRecord;
        for (const name of names) expect(index.get(rosterKey(rec))?.get(name), `seed ${seed} ${host}/${team}/${channel}/${name}`).toBe(oracle(rec, agents, name));
      }
    }
  });
});
