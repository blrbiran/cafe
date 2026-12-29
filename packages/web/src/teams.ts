import type { AgentRecord } from "@cafe/protocol";
import { agentsByMember, rosterKey } from "@cafe/protocol/names";
import type { TeamNavigationView } from "@cafe/protocol/views";
import { reportedTerminalWait } from "@cafe/protocol/work-state";
import type { TeamView } from "./api.ts";

/**
 * Distinct team names (#126): the Teams nav badge was hard-coded to 0. r48: a fully offline team has
 * no registered agent, so the rosters from `/api/teams` count too.
 */
export function teamsIn(agents: AgentRecord[], rosters: { team: string }[] = []): string[] {
  const names = [...agents.map((a) => a.team), ...rosters.map((r) => r.team)];
  return [...new Set(names.filter((t): t is string => typeof t === "string" && t.length > 0))].sort();
}

/** No running-state evidence (e.g. a remote roster) is not a voluntary stop. */
export function backgroundStopped(roster: TeamNavigationView["roster"]): boolean {
  const members = roster.filter((m) => m.mode !== "tui" && m.run !== "terminal");
  return members.length > 0 && members.every((m) => m.run === "stopped");
}

/** Which of stop and start would change something for a team's background members. */
export function backgroundControls(roster: TeamView["roster"]): { stop: boolean; start: boolean } {
  const background = roster.filter((m) => m.mode !== "tui");
  return {
    stop: background.some((m) => m.run !== "stopped"),
    start: background.some((m) => m.run === undefined || m.run === "stopped" || m.run === "failed"),
  };
}

/** Join the directory's stable details and usage to current supervisor and registry facts. */
export function withLiveTeamFacts(teams: TeamView[], navigation: TeamNavigationView[], agents: AgentRecord[]): TeamView[] {
  const byMember = agentsByMember(agents);
  const runtime = new Map(navigation.map((team) => [rosterKey(team), new Map(team.roster.map((m) => [m.name, m.run]))]));
  return teams.map((team) => {
    const key = rosterKey(team);
    const members = byMember.get(key);
    const runs = runtime.get(key);
    const roster = team.roster.map((m) => {
      const a = members?.get(m.name);
      return { ...m, run: runs?.get(m.name), address: a?.address, status: a?.status,
        waitingFor: a ? reportedTerminalWait(a) : undefined, currentThread: a?.activeOrders?.findLast((order) => order.started)?.threadId };
    });
    return { ...team, roster, online: roster.filter((m) => m.status && m.status !== "offline").length };
  });
}
