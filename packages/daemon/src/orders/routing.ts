import type { RoutingDecision } from "@cafe/protocol";

/**
 * Round 90 (#319 v7 C1): the pure decision builders behind `Daemon.route()`.
 *
 * These take already-resolved facts (the resolved team front door, the eligible agents, the parent
 * Order and its registry record) and return a `RoutingDecision`. They do not read the registry,
 * rosters, the router or a clock, so they can be unit-tested without a Daemon. `route()` keeps the
 * lookup order and only calls into them once its facts are in hand.
 *
 * Failure codes and reason strings are byte-for-byte the ones the Daemon emitted before the move;
 * `routing:eval` (67/67) and `routing-rules`/`escalate` are the control arms.
 */

export interface FrontDoorResult {
  ids: string[];
  failure?: "unknown_team" | "team_offline" | "ambiguous_team" | "loose_team" | "no_orchestrator" | "self_delivery";
}

export function frontDoorDecision(name: string, result: FrontDoorResult): RoutingDecision {
  const reason = result.failure === "self_delivery"
    ? `you are the front door of ${name}; address a member explicitly`
    : result.failure === "loose_team"
      ? `team ${name} is only known from live registrations (loose); run \`cafe team sync\` in its roster directory to publish the roster`
      : result.failure ? `team ${name}: ${result.failure}` : `team ${name} front door (orchestrator)`;
  return { targets: result.ids, mode: "unicast", reason, router: "explicit", candidates: [], failure: result.failure };
}

export function noOwnerDecision(): RoutingDecision {
  return { targets: [], mode: "unicast", reason: "no Barista appears responsible for this Order", router: "llm", candidates: [], confidence: 0, fanout: 0, noOwner: true };
}

/**
 * A non-default channel with no eligible member is not "no barista available": name the scope so an
 * agent does not read it as "everyone is offline" (v4-11). `elsewhere` is true when any barista is
 * online outside this channel.
 */
export function channelFailure(decision: RoutingDecision, channel: string, defaultChannel: string, elsewhere: boolean): RoutingDecision {
  if (decision.noOwner) return noOwnerDecision();
  if (decision.targets.length || decision.failure) return decision;
  return { ...decision, failure: channel !== defaultChannel || elsewhere ? "no_channel_members" : "no_online_barista" };
}

/** An explicit broadcast: to the whole team when the channel is scoped, else to everyone eligible. */
export function broadcastDecision(
  targets: string[],
  opts: { ambiguousChannel: boolean; channel: string; team?: { team: string }; defaultChannel: string; elsewhere: boolean },
): RoutingDecision {
  if (opts.ambiguousChannel) return { targets: [], mode: "broadcast", reason: `channel #${opts.channel} is shared; select a team before broadcasting`, router: "explicit", candidates: [], failure: "ambiguous_channel" };
  return channelFailure(
    { targets, mode: "broadcast", reason: opts.team ? `explicit broadcast to team ${opts.team.team}` : "customer asked everyone", router: "explicit", candidates: [] },
    opts.channel, opts.defaultChannel, opts.elsewhere,
  );
}

/**
 * An escalation never consults the router: explicit target, else the channel when broadcast was
 * asked for, else the parent Order's sender. A person or an offline parent is a visible failure —
 * never a broadcast to unrelated agents (v4-11, the #72 dogfooding bug).
 */
export function escalationDecision(input: {
  hasTo: boolean;
  parentOrderId?: string;
  parent?: { from: { id: string; address: string } };
  parentRecord?: { agentId: string; address: string; role: string; status: string };
}): RoutingDecision {
  if (input.hasTo) return { targets: [], mode: "unicast", reason: "", router: "explicit", candidates: [] }; // caller handles explicit first
  const parent = input.parent;
  const rec = input.parentRecord;
  if (parent && (parent.from.id.startsWith("cli:") || rec?.role === "customer")) {
    return { targets: [], mode: "unicast", reason: "the requester is a person; ask for clarification in the original conversation", router: "explicit", candidates: [], failure: "parent_not_agent" };
  }
  if (rec && rec.role === "barista" && rec.status !== "offline") {
    return { targets: [rec.agentId], mode: "unicast", reason: `escalate to parent ${rec.address}`, router: "explicit", candidates: [] };
  }
  return {
    targets: [],
    mode: "unicast",
    reason: `parent ${parent?.from.address ?? input.parentOrderId} is not an online barista`,
    router: "explicit",
    candidates: [],
    failure: "parent_offline",
  };
}
