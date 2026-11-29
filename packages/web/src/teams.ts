import type { AgentRecord } from "@cafe/protocol";

/** Distinct team names among registered agents (#126): the Teams nav badge was hard-coded to 0. */
export function teamsIn(agents: AgentRecord[]): string[] {
  return [...new Set(agents.map((a) => a.team).filter((t): t is string => typeof t === "string" && t.length > 0))].sort();
}