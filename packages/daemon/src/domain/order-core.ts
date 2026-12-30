import { eventRoute, orderReplyView, type Order, type RoutingDecision, type ThreadEnvelope, type ThreadEventBody } from "@cafe/protocol";
import { hasPendingTarget, isPendingTarget, settledStatus } from "./settlement.ts";

/** #552: how long an Order may wait in a member's queue. A fixed bound: a member whose goal never ends, or two that wait for each other, must not hold it forever. */
export const QUEUED_MAX_MS = 24 * 60 * 60_000;

/**
 * Phase 3 (#319): the one delivery state machine. Before this file the same transition existed in
 * `Daemon.track()` (live), in `Daemon.recover()`'s inline replay loop, and again in the timer
 * callbacks (`targetFailed`/`finishGrace`/`finishOnDeadline`). They had already drifted (see
 * docs/superpowers/specs/2026-12-07-cafe-order-core-phase3-design.md §0).
 *
 * This module is pure: no Store, no Peer, no clock of its own, no timers. Time is an input
 * (`ctx.now`, `env.at`); every side effect is returned as a declarative `OrderEffect` the shell
 * executes. The architecture boundary test allows only `@cafe/protocol` and `./*.ts` imports here.
 */
export type TargetPhase = "pending" | "acked" | "done" | "failed";

export interface OrderState {
  order: Order;
  decision?: RoutingDecision;
  targets: Map<string, TargetPhase>;
  /**
   * Round 102 (#319): pending targets this Host has handed to a route (`dispatch-verified`) or whose
   * `order.delivered` for the current assignment is in the journal. A pending target outside this set
   * was never sent: it is dispatched when its route appears, and its ack lease never runs.
   * In memory only — the recovery fold rebuilds it from `order.delivered`.
   */
  sent: ReadonlySet<string>;
  candidates: string[];
  replied: boolean;
  status: "open" | "done" | "failed" | "cancelled";
  lastProgressAt?: number;
  /** Round 194: the cap on what the Order does now. Waiting for its turn: `QUEUED_MAX_MS`; once started: `deadlineHardMs`. */
  hardDeadlineAt?: number;
  deadlineAt?: number;
  graceAt?: number;
}

export interface OrderTiming {
  ackTimeoutMs: number;
  heartbeatIntervalMs: number;
  /** Module constant HEARTBEAT_MISSES, not a config knob. */
  heartbeatMisses: number;
  unicastDeadlineMs: number;
  deadlineIdleMs?: number;
  broadcastDeadlineMs: number;
  deadlineHardMs?: number;
  graceMs: number;
}

export interface OrderContext {
  now: number;
  /** True only on the Host that owns the Order; a replica never drives this machine. */
  ownOrder: boolean;
  /** The current durable assignment ID for one target, if any. */
  assignmentIdOf(agentId: string): string | undefined;
  timing: OrderTiming;
  /**
   * E3 (#293): the target's live registry record says it is waiting at a dialog bound to this Order.
   * Present only on the live fold; a journal replay has no dialog evidence and returns false.
   */
  isWaitingForInput?(order: Order, agentId: string): boolean;
}

export type OrderInput =
  | { kind: "event"; env: ThreadEnvelope }
  | { kind: "timer"; timer: "ack" | "heartbeat" | "deadline" | "grace"; agentId?: string; afterPause?: true }
  | { kind: "command"; command: "dispatch-start" | "dispatch-verified" | "cancel"; agentId?: string; by?: string }
  | { kind: "command"; command: "finish"; status: "done" | "failed" | "cancelled" }
  | { kind: "command"; command: "fail-target"; agentId: string; reason: string; emit: boolean }
  | { kind: "command"; command: "ensure-target"; agentId: string }
  /** Round 102: a hand-off that did not reach the recipient (its peer left mid-way): not sent. */
  | { kind: "command"; command: "unsent"; agentId: string }
  | { kind: "resume" };

export type OrderEffect =
  | { kind: "emit"; event: ThreadEventBody }
  | { kind: "close"; status: "done" | "failed" | "cancelled" }
  | { kind: "dispatch"; agentId: string }
  | { kind: "probe"; agentId: string }
  | { kind: "arm-ack"; agentId: string }
  | { kind: "arm-heartbeat"; agentId: string }
  | { kind: "retry-ack"; agentId: string }
  | { kind: "clear"; agentId?: string };

export interface OrderInit {
  decision?: RoutingDecision;
  targets?: Iterable<string>;
  deadlineAt?: number;
  hardDeadlineAt?: number;
}

export function initialOrderState(order: Order, init: OrderInit = {}): OrderState {
  const state: OrderState = {
    order,
    ...(init.decision ? { decision: init.decision } : {}),
    targets: new Map([...(init.targets ?? [])].map((id): [string, TargetPhase] => [id, "pending"])),
    sent: new Set(),
    // The unicast fallback queue is the router's candidate list; live seeding did this separately.
    candidates: [...(init.decision?.candidates ?? [])],
    replied: false,
    status: "open",
    ...(init.deadlineAt !== undefined ? { deadlineAt: init.deadlineAt } : {}),
    ...(init.hardDeadlineAt !== undefined ? { hardDeadlineAt: init.hardDeadlineAt } : {}),
  };
  return state;
}

function hasIdleDeadline(state: OrderState): boolean {
  return state.order.deadlineMs === undefined && state.decision?.mode === "unicast";
}

/** `armDeadline`'s arithmetic, moved here so live and replay cannot disagree. */
function deadlineFor(state: OrderState, timing: OrderTiming): number | undefined {
  if (state.status !== "open") return undefined;
  const { order } = state;
  if (order.kind === "notice") return order.createdAt + (order.deadlineMs ?? timing.broadcastDeadlineMs);
  const unicast = state.decision?.mode === "unicast";
  const idleMs = unicast ? (timing.deadlineIdleMs ?? timing.unicastDeadlineMs) : timing.broadcastDeadlineMs;
  const at = order.deadlineMs !== undefined
    ? order.createdAt + order.deadlineMs
    : unicast
      ? (state.lastProgressAt ?? order.createdAt) + idleMs
      : order.createdAt + idleMs;
  return Math.min(at, state.hardDeadlineAt ?? order.createdAt + QUEUED_MAX_MS);
}

function withDeadline(state: OrderState, timing: OrderTiming): OrderState {
  // A notice is bounded by its own broadcast window; `armDeadline` never applied the hard cap to it.
  const hardDeadlineAt = state.order.kind === "notice"
    ? state.hardDeadlineAt
    : state.hardDeadlineAt ?? (state.status === "open" ? state.order.createdAt + QUEUED_MAX_MS : undefined);
  const next = hardDeadlineAt === state.hardDeadlineAt ? state : { ...state, hardDeadlineAt };
  const deadlineAt = deadlineFor(next, timing);
  return deadlineAt === next.deadlineAt ? next : { ...next, deadlineAt };
}

/**
 * Round 102 (#319): the deadlines an Order starts with once routed — the one rule the creation event,
 * a replacement, a clarification answer and the live tracking all use (it was hand-copied four times
 * in the daemon and had drifted: a notice got the hard cap there but not in replay).
 */
export function routeDeadlines(order: Order, decision: RoutingDecision, timing: OrderTiming): { deadlineAt: number; hardDeadlineAt?: number } {
  const state = withDeadline(initialOrderState(order, { decision }), timing);
  return { deadlineAt: state.deadlineAt!, ...(state.hardDeadlineAt !== undefined ? { hardDeadlineAt: state.hardDeadlineAt } : {}) };
}

/** Round 194: from `at` the Order waits for a member's turn (put back, or another candidate takes over), or is worked on. Waiting never uses up the time for the work. */
function enter(phase: "wait" | "work", state: OrderState, at: number, timing: OrderTiming): OrderState {
  const cap = phase === "wait" ? QUEUED_MAX_MS : timing.deadlineHardMs ?? Number.POSITIVE_INFINITY;
  return withDeadline({ ...state, hardDeadlineAt: at + cap, lastProgressAt: at }, timing);
}

/** `settledStatus` + close, as one transition. */
function settle(state: OrderState, effects: OrderEffect[]): OrderState {
  if (state.status !== "open") return state;
  const outcome = settledStatus(state.order.kind, state.targets, state.replied);
  if (!outcome) return state;
  effects.push({ kind: "close", status: outcome });
  return { ...state, status: outcome };
}

function withSent(state: OrderState, agentId: string, sent: boolean): OrderState {
  if (state.sent.has(agentId) === sent) return state;
  const next = new Set(state.sent);
  if (sent) next.add(agentId);
  else next.delete(agentId);
  return { ...state, sent: next };
}

/**
 * Round 102: a target waiting for its first hand-off may give up after one reconnect window only when
 * another candidate can take the Order; otherwise failing would just fail the whole Order.
 */
export function hasFallback(state: OrderState): boolean {
  return state.decision?.mode === "unicast" && state.candidates.length > 0 && !state.order.clarificationRecipient;
}

/** `targetFailed`, including its unicast fallback and settle step. */
function failTarget(state: OrderState, agentId: string, reason: string, emit: boolean, at: number, timing: OrderTiming): { state: OrderState; effects: OrderEffect[] } {
  const effects: OrderEffect[] = [];
  if (state.status !== "open") return { state, effects };
  const phase = state.targets.get(agentId);
  if (phase === "done" || phase === "failed") return { state, effects };
  effects.push({ kind: "clear", agentId });
  const targets = new Map(state.targets);
  targets.set(agentId, "failed");
  let next: OrderState = { ...state, targets };
  if (emit) effects.push({ kind: "emit", event: { type: "order.failed", agentId, reason } });
  // A lost lease or connection does not prove an accepted assignment stopped. The phase is
  // also available during replay, even if the owner crashed before committing the close.
  if (phase === "pending" && next.decision?.mode === "unicast") {
    const [candidate, ...candidates] = next.candidates;
    if (candidate) {
      effects.push({ kind: "dispatch", agentId: candidate });
      return { state: enter("wait", { ...next, candidates }, at, timing), effects };
    }
  }
  next = settle(next, effects);
  return { state: next, effects };
}

function onEvent(state: OrderState, env: ThreadEnvelope, ctx: OrderContext): { state: OrderState; effects: OrderEffect[] } {
  const effects: OrderEffect[] = [];
  if (state.status !== "open") return { state, effects };
  const ev = env.event;
  // Today's live guard: a clarification answer Thread only accepts acks/replies from the exact
  // recipient Host; a normalized final from the dispatching owner is also valid.
  const recipient = state.order.clarificationRecipient;
  if (recipient && "agentId" in ev) {
    const ownerDecision = ev.type === "order.final-accepted" || ev.type === "order.failed" || ev.type === "order.dispatch-failed";
    if (ev.agentId !== recipient.id || (env.host !== recipient.host && !(ownerDecision && env.host === state.order.from.host))) {
      return { state, effects };
    }
  }
  switch (ev.type) {
    case "order.created":
    case "order.routed": {
      // The route arrives in `order.routed`, or in `order.created` when it was known at creation
      // (v14 L9); a replay folds either from the journal. A replacement seeds its decision from
      // `order.replaced` before the fold, so the `state.decision` guard makes this a no-op there.
      const route = eventRoute(ev);
      if (!route || state.decision) break;
      const targets = new Map(state.targets);
      for (const id of route.decision.targets) if (!targets.has(id)) targets.set(id, "pending");
      return { state: withDeadline({ ...state, decision: route.decision, targets, candidates: [...route.decision.candidates] }, ctx.timing), effects };
    }
    case "order.assigned": {
      // An older owner may already have assigned a fallback after an acked target failed. Recover
      // that durable choice, without creating a new one when only the original failure was saved.
      const id = ev.assignment.targetAgentId;
      const consumed = state.candidates.indexOf(id);
      if (consumed < 0 || ctx.assignmentIdOf(id) !== ev.assignment.assignmentId || env.host !== state.order.from.host) break;
      return { state: { ...state, candidates: state.candidates.slice(consumed + 1) }, effects };
    }
    case "order.acked": {
      if (state.targets.get(ev.agentId) !== "pending") break;
      const targets = new Map(state.targets);
      targets.set(ev.agentId, "acked");
      effects.push({ kind: "arm-heartbeat", agentId: ev.agentId });
      return { state: withDeadline({ ...state, targets, lastProgressAt: env.at }, ctx.timing), effects };
    }
    case "order.started": {
      // It proves the receipt too: the ack may have been lost.
      const phase = state.targets.get(ev.agentId);
      if (phase !== "pending" && phase !== "acked") break;
      const targets = new Map(state.targets);
      targets.set(ev.agentId, "acked");
      effects.push({ kind: "arm-heartbeat", agentId: ev.agentId });
      return { state: enter("work", { ...state, targets }, env.at, ctx.timing), effects };
    }
    case "order.heartbeat": {
      if (ev.assignmentId !== undefined && ev.assignmentId !== ctx.assignmentIdOf(ev.agentId)) break;
      if (state.targets.get(ev.agentId) === "acked") effects.push({ kind: "arm-heartbeat", agentId: ev.agentId });
      // E3 (#293): a heartbeat at a bound dialog proves the lease, not progress. Keeping the idle
      // window still is what lets the existing deadline bound an unattended terminal wait; the
      // ack lease is renewed above as usual.
      if (hasIdleDeadline(state) && state.targets.get(ev.agentId) === "acked" && ctx.isWaitingForInput?.(state.order, ev.agentId)) return { state, effects };
      return { state: withDeadline({ ...state, lastProgressAt: env.at }, ctx.timing), effects };
    }
    case "order.replied":
    case "order.overridden":
    case "order.final-accepted": {
      const reply = orderReplyView(ev);
      if (!reply) break;
      if (!reply.final) {
        if (ev.type !== "order.replied" || state.targets.get(reply.agentId) !== "acked") break;
        effects.push({ kind: "arm-heartbeat", agentId: reply.agentId });
        // #552: put back in the member's queue. The wait has a cap of its own, so two members that wait
        // for each other still end; only `order.started` says the turn came, not any progress note.
        if (ev.queued && state.decision?.mode === "unicast") return { state: enter("wait", state, env.at, ctx.timing), effects };
        break;
      }
      effects.push({ kind: "clear", agentId: reply.agentId });
      const targets = new Map(state.targets);
      targets.set(reply.agentId, "done");
      let next: OrderState = { ...state, targets, replied: true };
      // In a fan-out one good answer is enough: give the others a short grace window instead of
      // holding the Thread to the deadline. `collect: all` deliberately has no grace.
      if (next.decision?.mode !== "unicast" && next.graceAt === undefined && hasPendingTarget(next.targets.values()) && next.order.collect !== "all") {
        next = { ...next, graceAt: env.at + ctx.timing.graceMs };
      }
      next = settle(next, effects);
      return { state: next, effects };
    }
    case "order.declined": {
      const phase = state.targets.get(ev.agentId);
      if (phase !== "pending" && phase !== "acked") break;
      effects.push({ kind: "clear", agentId: ev.agentId });
      const targets = new Map(state.targets);
      targets.set(ev.agentId, "done");
      let next: OrderState = { ...state, targets };
      if (next.decision?.mode === "unicast" && !next.replied) {
        const candidate = next.candidates.shift();
        if (candidate) {
          effects.push({ kind: "dispatch", agentId: candidate });
          return { state: enter("wait", next, env.at, ctx.timing), effects };
        }
      }
      next = settle(next, effects);
      return { state: next, effects };
    }
    case "order.delivered": {
      // Round 102: the journal's proof that the current assignment reached its recipient. Matched by
      // assignment, not by Host: the assignment already binds the target Host, and after a restart
      // the registry that would name the Host may still be empty.
      if (state.targets.get(ev.agentId) !== "pending") break;
      const current = ctx.assignmentIdOf(ev.agentId);
      if ((ev.assignmentId ?? undefined) !== current) break;
      // Newly sent (the owner restarted before its own hand-off was verified): the ack lease starts now.
      if (!state.sent.has(ev.agentId)) effects.push({ kind: "arm-ack", agentId: ev.agentId });
      return { state: withSent(state, ev.agentId, true), effects };
    }
    case "order.dispatch-failed": {
      if (state.targets.get(ev.agentId) !== "pending") break;
      if (ctx.assignmentIdOf(ev.agentId) !== ev.assignmentId) break;
      return failTarget(state, ev.agentId, ev.reason, true, env.at, ctx.timing);
    }
    case "order.failed": {
      if (!ev.agentId) break;
      // The `order.failed` event is the record; the transition must not append a duplicate.
      return failTarget(state, ev.agentId, ev.reason, false, env.at, ctx.timing);
    }
    default:
      break;
  }
  return { state, effects };
}

function onTimer(state: OrderState, timer: "ack" | "heartbeat" | "deadline" | "grace", agentId: string | undefined, ctx: OrderContext, afterPause = false): { state: OrderState; effects: OrderEffect[] } {
  const effects: OrderEffect[] = [];
  if (state.status !== "open") return { state, effects };
  switch (timer) {
    case "ack": {
      if (!agentId) return { state, effects };
      if (state.targets.get(agentId) !== "pending") return { state, effects };
      // Round 102: a target never handed off has no lease to miss. The only lease it can hold is the
      // one reconnect window recovery gives it when a fallback candidate exists (`armFromState`).
      if (!state.sent.has(agentId)) {
        return hasFallback(state) ? failTarget(state, agentId, "recipient unavailable after restart", true, ctx.now, ctx.timing) : { state, effects };
      }
      // Clarification answers retry delivery instead of failing: there is a person at the other end
      // and #208 keeps the roster identity across a restart. The retry is a new hand-off: not sent.
      if (state.order.clarificationRecipient) return { state: withSent(state, agentId, false), effects: [{ kind: "retry-ack", agentId }] };
      effects.push({ kind: "probe", agentId });
      const failed = failTarget(state, agentId, "no ack", true, ctx.now, ctx.timing);
      return { state: failed.state, effects: [...effects, ...failed.effects] };
    }
    case "heartbeat": {
      if (!agentId || state.targets.get(agentId) !== "acked") return { state, effects };
      return failTarget(state, agentId, afterPause ? "lost (missed heartbeats after a local pause)" : "lost (missed heartbeats)", true, ctx.now, ctx.timing);
    }
    case "deadline": {
      if (state.order.kind === "notice") {
        effects.push({ kind: "close", status: "done" });
        return { state: { ...state, status: "done" }, effects };
      }
      const all = state.order.collect === "all";
      const atHardCap = state.hardDeadlineAt !== undefined && ctx.now >= state.hardDeadlineAt;
      const deadlineReason = atHardCap ? "deadline_hard" : state.order.deadlineMs !== undefined ? "deadline" : "deadline_idle";
      const targets = new Map(state.targets);
      for (const [id, phase] of targets) {
        if (!isPendingTarget(phase)) continue;
        // #181: say which bound fired — no progress (`deadline_idle`) or past the hard cap. E3 (#293):
        // a target stopped at a bound dialog gets its own reason so the asker knows the terminal,
        // not the work, is what ran out of time.
        const reason = hasIdleDeadline(state) && !atHardCap && phase === "acked" && ctx.isWaitingForInput?.(state.order, id)
          ? "waiting for input in its terminal"
          : deadlineReason;
        effects.push({ kind: "clear", agentId: id });
        targets.set(id, all ? "done" : "failed");
        effects.push(all
          ? { kind: "emit", event: { type: "order.declined", agentId: id, reason, unavailable: true, skipped: true } }
          : { kind: "emit", event: { type: "order.failed", agentId: id, reason, unavailable: true } });
      }
      let next: OrderState = { ...state, targets };
      next = settle(next, effects);
      return { state: next, effects };
    }
    case "grace": {
      // #332 (Round 170): the first answer plus grace ends the caller's wait. A target that never
      // acknowledged is skipped (recorded, never booked as a decline). One that acknowledged is
      // working: it is released without any event, so nothing calls it skipped, and its answer
      // is still accepted and shown after the close (daemon `acceptAgentFinal`).
      const targets = new Map(state.targets);
      for (const [id, phase] of targets) {
        if (!isPendingTarget(phase)) continue;
        effects.push({ kind: "clear", agentId: id });
        targets.set(id, "done");
        if (phase === "pending") {
          effects.push({ kind: "emit", event: { type: "order.declined", agentId: id, reason: "skipped: another Barista answered first", unavailable: true, skipped: true } });
        }
      }
      let next: OrderState = { ...state, graceAt: undefined, targets };
      next = settle(next, effects);
      return { state: next, effects };
    }
  }
}

function onCommand(state: OrderState, input: Extract<OrderInput, { kind: "command" }>, ctx: OrderContext): { state: OrderState; effects: OrderEffect[] } {
  const effects: OrderEffect[] = [];
  if (state.status !== "open" && input.command !== "finish") return { state, effects };
  switch (input.command) {
    case "dispatch-start": {
      if (!input.agentId) return { state, effects };
      // Live `dispatch` set `pending` unconditionally before any I/O; keep that exact write.
      const targets = new Map(state.targets);
      targets.set(input.agentId, "pending");
      // A new hand-off attempt: sent again only once it reaches a route (`dispatch-verified`).
      const next = withSent({ ...state, targets }, input.agentId, false);
      // A dispatch that begins after the deadline is the deadline, not a delivery (live: `dispatch`
      // calls `finishOnDeadline` synchronously).
      if (next.deadlineAt !== undefined && ctx.now >= next.deadlineAt) {
        return onTimer(next, "deadline", undefined, ctx);
      }
      return { state: next, effects };
    }
    case "dispatch-verified": {
      if (!input.agentId) return { state, effects };
      effects.push({ kind: "arm-ack", agentId: input.agentId });
      return { state: withSent(state, input.agentId, true), effects };
    }
    case "fail-target":
      return failTarget(state, input.agentId, input.reason, input.emit, ctx.now, ctx.timing);
    case "unsent":
      if (state.targets.get(input.agentId) !== "pending") return { state, effects };
      effects.push({ kind: "clear", agentId: input.agentId });
      return { state: withSent(state, input.agentId, false), effects };
    case "ensure-target": {
      const targets = new Map(state.targets);
      if (!targets.has(input.agentId)) targets.set(input.agentId, "pending");
      return { state: { ...state, targets }, effects };
    }
    case "cancel": {
      if (state.status !== "open") return { state, effects };
      effects.push({ kind: "clear" });
      effects.push({ kind: "close", status: "cancelled" });
      return { state: { ...state, status: "cancelled" }, effects };
    }
    case "finish": {
      if (state.status !== "open") return { state, effects };
      effects.push({ kind: "clear" });
      effects.push({ kind: "close", status: input.status });
      return { state: { ...state, status: input.status }, effects };
    }
  }
}

export function reduceOrder(state: OrderState, input: OrderInput, ctx: OrderContext): { state: OrderState; effects: OrderEffect[] } {
  if (!ctx.ownOrder) return { state, effects: [] };
  switch (input.kind) {
    case "event":
      return onEvent(state, input.env, ctx);
    case "timer":
      return onTimer(state, input.timer, input.agentId, ctx, input.afterPause);
    case "command":
      return onCommand(state, input, ctx);
    case "resume": {
      const effects: OrderEffect[] = [];
      if (state.status !== "open") return { state, effects };
      // Today's recovery rule: a restart counts as progress only while a target is still acked
      // (`daemon.ts:6912`). Heartbeats are not persisted, so the journal's last ack may already be
      // outside the idle window even though the Barista is alive.
      if ([...state.targets.values()].some((phase) => phase === "acked")) {
        return { state: withDeadline({ ...state, lastProgressAt: ctx.now }, ctx.timing), effects };
      }
      return { state: withDeadline(state, ctx.timing), effects };
    }
  }
}

/**
 * The terminal state a journal replay must mint if its own events never recorded it. Only the
 * events the journal cannot contain are produced here; a close whose event is already in the
 * journal is suppressed by the shell (`facts.close`).
 */
export function finalizeReplay(state: OrderState, ctx: OrderContext): { state: OrderState; effects: OrderEffect[] } {
  const effects: OrderEffect[] = [];
  // A settled fold already produced its close effect, which the replay dropped. Return it again;
  // the shell's close is idempotent (journal close check + one-shot guard).
  if (state.status !== "open") return { state, effects: [{ kind: "close", status: state.status }] };
  if (state.order.needsHuman) {
    effects.push({ kind: "close", status: "done" });
    return { state: { ...state, status: "done", deadlineAt: undefined, hardDeadlineAt: undefined }, effects };
  }
  // A replacement carries its route in `created.decision`; only an Order with no route at all was
  // interrupted before routing finished (`recover()` 6878-6882).
  if (!state.decision) {
    effects.push({ kind: "emit", event: { type: "order.failed", reason: "daemon restarted before routing finished" } });
    effects.push({ kind: "close", status: "failed" });
    return { state: { ...state, status: "failed", deadlineAt: undefined, hardDeadlineAt: undefined }, effects };
  }
  // A committed abstention is already a failed route, even for notices (which normally settle
  // without a reply). Recovery can lose the diagnostic event, not change the terminal outcome.
  if (state.decision.noOwner) {
    return { state: { ...state, status: "failed", deadlineAt: undefined, hardDeadlineAt: undefined }, effects: [{ kind: "close", status: "failed" }] };
  }
  const settled = settle(state, effects);
  return { state: settled, effects };
}

/**
 * What a replayed state still asks for. Grace is deliberately excluded.
 *
 * Round 102 (#319): a pending target that was never sent is handed off when its route appears
 * (`dispatch`), not after an ack lease; it gets a lease too only as the one reconnect window that lets
 * a fallback candidate take over. A sent target waits for its ack; an acked one for its heartbeat.
 */
export function armFromState(state: OrderState): { dispatch: string[]; ack: string[]; heartbeat: string[] } {
  const dispatch: string[] = [];
  const ack: string[] = [];
  const heartbeat: string[] = [];
  const fallback = hasFallback(state);
  for (const [agentId, phase] of state.targets) {
    if (phase === "pending") {
      if (state.sent.has(agentId)) ack.push(agentId);
      else {
        dispatch.push(agentId);
        if (fallback) ack.push(agentId);
      }
    } else if (phase === "acked") heartbeat.push(agentId);
  }
  return { dispatch, ack, heartbeat };
}
