import { isDeepStrictEqual } from "node:util";
import { eventRoute, orderReplyView, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
import type { Store } from "./store.ts";

export type HistoricalAnswer = NonNullable<ThreadMeta["followupOutcome"]>["answer"];
export interface FollowupProjectionState {
  lastAnswer?: HistoricalAnswer;
  active?: {
    orderId: string;
    turn: number;
    emptyRoute: boolean;
    closed: boolean;
    answer?: HistoricalAnswer;
  };
}

export function emptyFollowupProjection(): FollowupProjectionState {
  return {};
}

/** Apply one journal event in append order; timestamps never determine event eligibility. */
export function applyFollowupEvent(state: FollowupProjectionState, env: ThreadEnvelope, addressOf?: (agentId: string) => string | undefined): FollowupProjectionState {
  const ev = env.event;
  if (ev.type === "order.created" || ev.type === "order.replaced") {
    // A creation that carries its route (v14 L9) knows whether it is empty. A replacement is never an
    // empty route: an unroutable replacement is refused before anything is written.
    const route = ev.type === "order.created" ? eventRoute(ev) : undefined;
    return { ...state, active: { orderId: ev.order.orderId, turn: ev.order.turn, emptyRoute: !!route && route.decision.targets.length === 0, closed: false } };
  }
  const active = state.active;
  if (!active || env.orderId !== active.orderId || active.closed) return state;
  if (ev.type === "order.routed") return { ...state, active: { ...active, emptyRoute: ev.decision.targets.length === 0 } };
  const reply = orderReplyView(ev);
  if (reply?.final) {
    const text = capPreview(reply.text);
    const answer: HistoricalAnswer = {
      orderId: env.orderId,
      turn: active.turn,
      agentId: reply.agentId,
      ...(addressOf?.(reply.agentId) ? { address: addressOf(reply.agentId) } : {}),
      ...(reply.source ? { source: reply.source } : {}),
      text: text.text,
      truncated: text.truncated,
    };
    return { ...state, active: { ...active, answer } };
  }
  if (ev.type === "order.closed") {
    const lastAnswer = ev.status === "done" && active.answer && active.turn >= (state.lastAnswer?.turn ?? 0) ? active.answer : state.lastAnswer;
    return { ...state, lastAnswer, active: { ...active, closed: true } };
  }
  return state;
}

/**
 * Round 96 (#319 v12 A1): the follow-up outcome is decided when the current Order closes as
 * failed, from `events` — the only read model — instead of a per-event projection with its own
 * cursor table. It folds the Thread's events that can change the state (creations, routing, closes
 * and final answers; `final_answer` is the indexed form of `orderReplyView(...)?.final`) with the
 * same pure `applyFollowupEvent`. The read walks the Thread's (thread_id, seq) range; it runs on a
 * failed close only.
 */
export function followupOutcomeAtClose(store: Store, meta: ThreadMeta, addressOf?: (agentId: string) => string | undefined): ThreadMeta["followupOutcome"] | undefined {
  let state = emptyFollowupProjection();
  for (const env of store.followupEvents(meta.threadId)) state = applyFollowupEvent(state, env, addressOf);
  return outcomeFor(state, meta, true);
}

/** The row with the outcome a failed Thread's events give now, or undefined when it is unchanged. */
export function redecideFollowupOutcome(store: Store, meta: ThreadMeta, addressOf?: (agentId: string) => string | undefined): ThreadMeta | undefined {
  const outcome = meta.status === "failed" ? followupOutcomeAtClose(store, meta, addressOf) : undefined;
  if (isDeepStrictEqual(outcome, meta.followupOutcome)) return undefined;
  const { followupOutcome: _stale, ...rest } = meta;
  return outcome ? { ...rest, followupOutcome: outcome } : rest;
}

/**
 * The Thread row after `env` when its follow-up outcome changes, else undefined. A failed close of
 * the current Order decides it; any other moment keeps it only while the row still describes that
 * failed Order (a new Order, a replacement or a status that left `failed` clears it, as the
 * per-event projection did).
 */
export function nextFollowupOutcome(store: Store, meta: ThreadMeta, env: ThreadEnvelope, addressOf?: (agentId: string) => string | undefined): ThreadMeta | undefined {
  let outcome = meta.followupOutcome;
  if (env.event.type === "order.closed" && env.orderId === meta.orderId && meta.status === "failed") outcome = followupOutcomeAtClose(store, meta, addressOf);
  else if (outcome && (meta.status !== "failed" || outcome.orderId !== meta.orderId)) outcome = undefined;
  if (isDeepStrictEqual(outcome, meta.followupOutcome)) return undefined;
  const { followupOutcome: _stale, ...rest } = meta;
  return outcome ? { ...rest, followupOutcome: outcome } : rest;
}

/** The outcome a fully read Thread shows: the prior answer beside a failed, empty-route follow-up. */
export function outcomeFor(state: FollowupProjectionState, meta: Pick<ThreadMeta, "orderId" | "status">, complete: boolean): ThreadMeta["followupOutcome"] | undefined {
  const active = state.active;
  return complete && meta.status === "failed" && active?.orderId === meta.orderId && active.closed && active.emptyRoute && state.lastAnswer
    ? { orderId: meta.orderId, answer: state.lastAnswer }
    : undefined;
}

function capPreview(text: string): { text: string; truncated: boolean } {
  if (text.length <= 300) return { text, truncated: false };
  let preview = text.slice(0, 300);
  const last = preview.charCodeAt(preview.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) preview = preview.slice(0, -1);
  return { text: preview, truncated: true };
}
