import type { AgentView } from "./api.ts";

export type AgentGroup =
  | { kind: "team"; key: string; team: string; channel: string; host: string; members: AgentView[] }
  | { kind: "agent"; key: string; members: [AgentView] };

/**
 * #126: one row per team, not one per member. A roster member is grouped by (host, team, channel)
 * and the group keeps every member so the card can show the duties; an agent with no roster member
 * name stays its own row (two same-named instances are two Agents — §4).
 */
export function groupAgents(agents: AgentView[]): AgentGroup[] {
  const teams = new Map<string, Extract<AgentGroup, { kind: "team" }>>();
  const solo: AgentGroup[] = [];
  for (const a of agents) {
    if (a.team && a.teamChannel && a.member) {
      const key = `${a.host}/${a.team}/${a.teamChannel}`;
      const group = teams.get(key) ?? { kind: "team" as const, key, team: a.team, channel: a.teamChannel, host: a.host, members: [] };
      group.members.push(a);
      teams.set(key, group);
    } else {
      solo.push({ kind: "agent", key: a.agentId, members: [a] });
    }
  }
  const byName = (x: AgentView, y: AgentView) => x.name.localeCompare(y.name) || x.address.localeCompare(y.address);
  for (const g of teams.values()) g.members.sort(byName);
  return [
    ...[...teams.values()].sort((x, y) => x.team.localeCompare(y.team) || x.host.localeCompare(y.host)),
    ...solo.sort((x, y) => byName(x.members[0], y.members[0])),
  ];
}