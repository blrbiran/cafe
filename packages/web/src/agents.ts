import { rosterKey } from "@cafe/protocol/names";
import type { TeamNavigationView } from "@cafe/protocol/views";
import type { AgentView } from "./api.ts";
import { backgroundStopped } from "./teams.ts";

export type AgentGroup =
  | { kind: "team"; key: string; team: string; channel: string; host: string; members: AgentView[]; total: number; duties: string[]; backgroundStopped?: true; launchFailed?: true }
  | { kind: "agent"; key: string; members: [AgentView] };

export function inAgentRail(group: AgentGroup, host: string): boolean {
  return group.kind === "agent" || group.host !== host || !group.backgroundStopped || group.members.some((member) => member.status !== "offline");
}

/**
 * #126: one row per team, not one per member. A roster member is grouped by (host, team, channel)
 * and the group keeps every member so the card can show the duties; an agent with no roster member
 * name stays its own row (two same-named instances are two Agents — §4).
 *
 * r48: a member that disconnects leaves the registry, so a fully offline team had no agent to
 * group and vanished. Every known roster gets a group with its total and duties, even when none
 * of its members is registered. The navigation rail decides separately which groups to show.
 */
export function groupAgents(agents: AgentView[], rosters: Array<TeamNavigationView & { total?: number }> = []): AgentGroup[] {
  const teams = new Map<string, Extract<AgentGroup, { kind: "team" }>>();
  const solo: AgentGroup[] = [];
  const groupFor = (host: string, team: string, channel: string) => {
    const key = rosterKey({ host, team, channel });
    const group = teams.get(key) ?? { kind: "team" as const, key, team, channel, host, members: [], total: 0, duties: [] };
    teams.set(key, group);
    return group;
  };
  for (const r of rosters) {
    const group = groupFor(r.host, r.team, r.channel);
    group.total = r.total ?? r.roster.length;
    if (backgroundStopped(r.roster)) group.backgroundStopped = true;
    if (r.roster.some((member) => member.run === "failed")) group.launchFailed = true;
    group.duties = r.roster.flatMap((m) => (m.duty ? [m.duty] : []));
  }
  for (const a of agents) {
    if (a.team && a.teamChannel && a.member) groupFor(a.host, a.team, a.teamChannel).members.push(a);
    else solo.push({ kind: "agent", key: a.agentId, members: [a] });
  }
  const byName = (x: AgentView, y: AgentView) => x.name.localeCompare(y.name) || x.address.localeCompare(y.address);
  for (const g of teams.values()) {
    g.members.sort(byName);
    g.total = Math.max(g.total, g.members.length);
    if (!g.duties.length) g.duties = g.members.flatMap((m) => (m.duty ? [m.duty] : []));
  }
  return [
    ...[...teams.values()].sort((x, y) => x.team.localeCompare(y.team) || x.host.localeCompare(y.host)),
    ...solo.sort((x, y) => byName(x.members[0], y.members[0])),
  ];
}
