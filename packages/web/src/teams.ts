import type { AgentRecord } from "@cafe/protocol";

/**
 * Distinct team names (#126): the Teams nav badge was hard-coded to 0. r48: a fully offline team has
 * no registered agent, so the rosters from `/api/teams` count too.
 */
export function teamsIn(agents: AgentRecord[], rosters: { team: string }[] = []): string[] {
  const names = [...agents.map((a) => a.team), ...rosters.map((r) => r.team)];
  return [...new Set(names.filter((t): t is string => typeof t === "string" && t.length > 0))].sort();
}
