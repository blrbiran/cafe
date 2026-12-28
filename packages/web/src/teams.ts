import type { AgentRecord } from "@cafe/protocol";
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
export function backgroundStopped(roster: TeamView["roster"]): boolean {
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
