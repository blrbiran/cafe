import { DEFAULT_CHANNEL, isOrchestratorDuty, type AgentRecord, type Order, type Party, type TeamRecord } from "@cafe/protocol";
import { rosterKey } from "./roster-store.ts";

/**
 * Round 92 (#319 v9 S5b): resolving team names — `to: <team>` (the front door), `to: <duty>`, the
 * team scope of an Order and "did you mean" names — as pure functions over one snapshot of the
 * rosters and agents. Split out of `daemon.ts`; the Daemon builds the snapshot (`teamView()`).
 */
export interface TeamView {
  /** Published rosters plus loose ones derived from live registrations (`liveRosters`). */
  readonly rosters: readonly TeamRecord[];
  readonly agents: readonly AgentRecord[];
  agent(agentId: string | undefined): AgentRecord | undefined;
  /** Whether an Order can reach `host` now. */
  hasOrderRoute(host: string): boolean;
  /** Local live registration must still agree with the replicated destination. */
  canAddress?(agent: AgentRecord): boolean;
}

/** Published and loose rosters, without computing any Thread statistics. */
export function liveRosters(saved: ReadonlyMap<string, TeamRecord>, agents: readonly AgentRecord[]): TeamRecord[] {
  const byKey = new Map(saved);
  // A team started only by TUIs (no `team start`) still appears: derive from live registrations.
  // An authoritative `.cafe` roster owns membership, and a tombstone must not be resurrected.
  for (const r of agents) {
    if (!r.team || !r.teamChannel) continue;
    const key = rosterKey({ host: r.host, team: r.team, channel: r.teamChannel });
    const rec = byKey.get(key);
    if (rec?.authoritative || rec?.removed) continue;
    // A copy: this is a view, and the saved loose roster must not collect live members (Round 92 fix).
    const next = rec ? { ...rec } : { team: r.team, host: r.host, channel: r.teamChannel, members: [], revision: 0 };
    const name = r.member ?? r.name;
    if (!next.members.some((m) => m.name === name)) {
      next.members = [...next.members, { name, duty: r.duty, description: r.description, tags: r.tags, scope: r.scope, mode: "headless" as const, dir: r.cwd, observer: r.observer }];
    }
    byKey.set(key, next);
  }
  return [...byKey.values()].filter((t) => !t.removed);
}

export function isTeamMember(rec: AgentRecord, team: TeamRecord, includeObserver = false): boolean {
  return rec.host === team.host && rec.team === team.team && rec.teamChannel === team.channel &&
    team.members.some((m) => m.name === (rec.member ?? rec.name) && (includeObserver || !m.observer));
}

export function teamScope(view: TeamView, order: Order): { team?: TeamRecord; ambiguous?: true } {
  if (!order.channel || order.channel === DEFAULT_CHANNEL) return {};
  const owners = view.rosters.filter((t) => t.channel === order.channel);
  if (owners.every((t) => !t.authoritative)) return {};
  const sender = view.agent(order.from.id);
  if (sender?.team && sender.teamChannel === order.channel) {
    const own = owners.find((t) => t.authoritative && isTeamMember(sender, t));
    return own ? { team: own } : { ambiguous: true };
  }
  if (owners.length === 1 && owners[0]!.authoritative) return { team: owners[0] };
  return owners.length ? { ambiguous: true } : {};
}

/**
 * `to: <team>` has one meaning in v4-13: the team's front door, its orchestrator. Reaching every
 * member requires an explicit `broadcast`.
 */
export function resolveTeamTarget(view: TeamView, name: string, host: string | undefined, sender: Party): { ids: string[]; failure?: "unknown_team" | "team_offline" | "ambiguous_team" | "loose_team" | "no_orchestrator" | "self_delivery" } {
  let teams = view.rosters.filter((t) => t.team === name && (!host || t.host === host));
  if (!teams.length) return { ids: [], failure: "unknown_team" };
  if (teams.length > 1) {
    // Prefer the sender's Host, then a team sharing the sender's own team channel.
    const sameHost = teams.filter((t) => t.host === sender.host);
    const pool = sameHost.length ? sameHost : teams;
    if (pool.length === 1) teams = pool;
    else {
      const senderRec = sender.id ? view.agent(sender.id) : undefined;
      const sameChannel = senderRec?.teamChannel ? pool.filter((t) => t.channel === senderRec.teamChannel) : [];
      if (sameChannel.length === 1) teams = sameChannel;
      else return { ids: [], failure: "ambiguous_team" };
    }
  }
  return teamFrontDoor(view, teams[0]!, sender);
}

export function teamFrontDoor(view: TeamView, team: TeamRecord, sender: Party): { ids: string[]; failure?: "loose_team" | "no_orchestrator" | "team_offline" | "self_delivery" } {
  const leads = team.members.filter((m) => isOrchestratorDuty(m.duty));
  // #196: a cohort known only from live registrations has no authoritative roster. That is a
  // different state from "a published roster has no front door", and the caller needs the fix.
  if (!team.authoritative) return { ids: [], failure: "loose_team" };
  if (leads.length !== 1 || leads[0]!.observer) return { ids: [], failure: "no_orchestrator" };
  const online = view.agents.filter((r) => isTeamMember(r, team) && (r.member ?? r.name) === leads[0]!.name &&
    r.role === "barista" && !r.observer && r.status !== "offline" && view.hasOrderRoute(r.host) && view.canAddress?.(r) !== false);
  if (online.length !== 1) return { ids: [], failure: "team_offline" };
  if (online[0]!.agentId === sender.id) return { ids: [], failure: "self_delivery" };
  return { ids: [online[0]!.agentId] };
}

/**
 * Names a caller could have meant (r48 "did you mean"): members and duties of the team in scope
 * first; with no scope, every live roster's team, member and duty names and the registered Agents.
 */
export function recipientNames(view: TeamView, order: Order): string[] {
  const { team } = teamScope(view, order);
  const rosters = team ? [team] : view.rosters;
  const names = rosters.flatMap((t) => [t.team, ...t.members.flatMap((m) => [m.name, ...(m.duty ? [m.duty] : [])])]);
  if (!team) names.push(...view.agents.filter((r) => r.role === "barista").map((r) => r.name));
  return [...new Set(names)];
}

function dutyNames(team: TeamRecord, duty: string): Set<string> {
  return new Set(team.members.filter((member) => member.duty?.trim().toLowerCase() === duty).map((member) => member.name));
}

function liveMembers(agents: Iterable<AgentRecord>, team: TeamRecord, names: ReadonlySet<string>): AgentRecord[] {
  const matches: AgentRecord[] = [];
  for (const agent of agents) {
    if (agent.host === team.host && agent.team === team.team && agent.teamChannel === team.channel &&
        names.has(agent.member ?? agent.name) && agent.role === "barista" && agent.status !== "offline") matches.push(agent);
  }
  return matches;
}

/** Canonical names take precedence over duties inside the sender's roster. */
export function rosterRecipient(team: TeamRecord, name: string, agents: Iterable<AgentRecord>) {
  const member = team.members.some((entry) => entry.name === name);
  const names = member ? new Set([name]) : dutyNames(team, name.trim().toLowerCase());
  return { member, known: names.size > 0, candidates: liveMembers(agents, team, names) };
}

/** A duty is a roster label in the current team scope. The agent that asks is never its own answer. */
export function resolveDuty(view: TeamView, order: Order, sender: Party, duty: string, host?: string): { ids: string[]; failure: "self_delivery" | "ambiguous_channel" | "ambiguous_duty" | "unknown_duty" | "unknown_team" | "no_online_barista" | "not_in_roster"; choices?: string[] } | { ids: string[]; failure?: undefined } {
  const want = duty.trim().toLowerCase();
  const matchesDuty = (member: { duty?: string }) => member.duty?.trim().toLowerCase() === want;
  const holdingTeams = (channel?: string) => view.rosters.filter((team) => team.authoritative &&
    (!channel || team.channel === channel) && team.members.some(matchesDuty));
  const describeHolders = (teams: TeamRecord[]) => teams.map((team) => {
    const addresses = view.agents.filter((agent) => agent.status !== "offline" && agent.role === "barista" && view.hasOrderRoute(agent.host) &&
      isTeamMember(agent, team, true) && team.members.some((member) => matchesDuty(member) && member.name === (agent.member ?? agent.name)))
      .map((agent) => agent.address);
    return `${team.team} in #${team.channel}${addresses.length ? ` (${addresses.join(", ")})` : ""}`;
  });
  const { team, ambiguous } = teamScope(view, order);
  if (ambiguous) return { ids: [], failure: "ambiguous_channel", choices: describeHolders(holdingTeams(order.channel)) };
  // #117: a duty is resolvable even when the Order carries no channel (the default channel). Prefer
  // the current scope; otherwise look across live rosters — a duty held by exactly one roster
  // resolves there. A name held by no roster at all, with no scope to place it in, is not a duty:
  // keep the honest `unknown_team` rather than claiming a duty name we cannot find.
  let target = team;
  if (!target) {
    const holders = holdingTeams();
    if (holders.length > 1) {
      const failure = new Set(holders.map((t) => t.channel)).size > 1 ? "ambiguous_channel" : "ambiguous_duty";
      return { ids: [], failure, choices: describeHolders(holders) };
    }
    target = holders[0];
  }
  if (!target) return { ids: [], failure: "unknown_team" };
  // #117: `duty@host` against a host that does not hold it is a duty miss, not an unknown team —
  // but only when the duty is real somewhere; a name nobody holds stays `unknown_team`.
  if (host && host !== target.host) {
    const known = view.rosters.some((t) => t.members.some((m) => m.duty?.trim().toLowerCase() === want));
    return { ids: [], failure: known ? "unknown_duty" : "unknown_team" };
  }
  const names = dutyNames(target, want);
  // Explicit `to: <duty>` can also reach an online observer (#117/#192).
  const holders = liveMembers(view.agents, target, names).filter((record) => view.canAddress?.(record) !== false);
  const candidates = holders.filter((record) => record.agentId !== sender.id);
  if (holders.length && !candidates.length) return { ids: [], failure: "self_delivery" };
  if (candidates.length > 1) return { ids: [], failure: "ambiguous_duty", choices: candidates.map((agent) => agent.address) };
  if (candidates.length === 1) return { ids: [candidates[0]!.agentId] };
  if (!names.size) return { ids: [], failure: "unknown_duty" };
  // #189: the duty exists in the roster but no in-roster member is online. If an out-of-roster
  // Agent with that duty is online, say so plainly — "nobody is online" would mislead the caller
  // into starting the member it can already see running.
  if (view.agents.some((r) => r.role === "barista" && r.status !== "offline" && (r.duty ?? "").trim().toLowerCase() === want)) {
    return { ids: [], failure: "not_in_roster" };
  }
  return { ids: [], failure: "no_online_barista" };
}

/**
 * Round 92 (#319 v6 P3 G2): the one member↔agent join. `teams()` and `rosterEntries()` each filtered
 * the whole registry per roster and then searched it per member (O(rosters × members × agents)).
 * This indexes the registry once: roster key → member name → the FIRST matching agent in registry
 * order, which is exactly what `agents.find((r) => (r.member ?? r.name) === m.name)` returned.
 */
export function agentsByMember(agents: readonly AgentRecord[]): Map<string, Map<string, AgentRecord>> {
  const index = new Map<string, Map<string, AgentRecord>>();
  for (const r of agents) {
    if (!r.team || !r.teamChannel) continue;
    const key = rosterKey({ host: r.host, team: r.team, channel: r.teamChannel });
    let members = index.get(key);
    if (!members) index.set(key, (members = new Map()));
    const name = r.member ?? r.name;
    if (!members.has(name)) members.set(name, r);
  }
  return index;
}
