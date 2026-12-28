import { askingAgent, eventRoute, MAX_CLOSED_CHILDREN, MAX_EARLIER_ADDRESSES, orderReplyView, recordedAddresses, type TargetState, type ThreadEnvelope, type ThreadEventBody, type ThreadMeta } from "@cafe/protocol";
import { pushBounded } from "../bounded.ts";
import { reportPreview } from "./thread-view.ts";

/** Metadata keeps only recent reply/decline summaries; the JSONL log has the full history. */
const MAX_META_REPLIES = 50;
const MAX_META_DECLINES = 50;
/** Attachments of every turn, listed on the Thread (deduplicated by id). */
const MAX_META_ATTACHMENTS = 50;
/**
 * #261: events that change what an observer can see. `order.heartbeat` (and any other lease-only
 * event) is deliberately absent: it renews liveness, not content, so it must not re-enter a digest.
 */
const CONTENT_ACTIVITY_EVENTS = new Set<string>([
  "order.created",
  "order.replaced",
  "order.delivered",
  "order.acked",
  "order.replied",
  "order.overridden",
  "order.final-accepted",
  "order.declined",
  "order.failed",
  "order.reported",
  "order.cancelled",
  "order.closed",
  "subthread.closed",
  "order.routed",
]);
const LATE_ANSWER_UPGRADES: ReadonlySet<string> = new Set(["pending", "acked", "unanswered", "skipped"]);

export function isContentActivity(event: ThreadEventBody): boolean {
  return CONTENT_ACTIVITY_EVENTS.has(event.type);
}

/**
 * Round 96: who gave this turn a final answer before it closed, first answer first — where a
 * follow-up goes. Event order decides (`late`), not `at < closedAt`: the last answer closes the
 * turn in the same millisecond, and the old comparison dropped it. A row written before `late`
 * existed falls back to the time, counting a tie as before the close (the common case).
 */
export function turnResponders(meta: Pick<ThreadMeta, "replies" | "closedAt">): string[] {
  const closedAt = meta.closedAt ?? Number.POSITIVE_INFINITY;
  return [...new Set(meta.replies.filter((reply) => !reply.late && reply.at <= closedAt).map((reply) => reply.agentId))];
}

/**
 * The initial row for a Thread, before `applyThreadState` folds the creating event into it.
 * It lives here so the live path and any future rebuild create a Thread the same way; the caller
 * owns the file path, caching and I/O.
 */
export function newThreadMeta(env: ThreadEnvelope, file: string, summarize: (body: string) => string): ThreadMeta {
  if (env.event.type !== "order.created" && env.event.type !== "order.replaced") {
    throw new Error("a Thread is created by order.created or order.replaced");
  }
  const order = env.event.order;
  return {
    threadId: env.threadId,
    orderId: env.orderId,
    kind: order.kind,
    ...(order.channel ? { channel: order.channel } : {}),
    ...(order.parentThreadId ? { parentThreadId: order.parentThreadId } : {}),
    ...(order.parentOrderId ? { parentOrderId: order.parentOrderId } : {}),
    ...(order.task ? { task: order.task } : {}),
    ...(order.parentOwnerVerified ? { parentOwnerVerified: true as const } : {}),
    ...(order.needsHuman ? { clarification: { orderId: order.orderId, question: order.body } } : {}),
    from: order.from,
    orderHost: order.from.host,
    ...(order.origin ? { origin: order.origin } : {}),
    ...(order.via ? { via: order.via } : {}),
    ...(order.provenanceVerified !== undefined ? { provenanceVerified: order.provenanceVerified } : {}),
    ...(order.personSent ? { personSent: true as const } : {}),
    targets: [],
    status: "routing",
    summary: summarize(order.body),
    summaryTurn: order.turn,
    createdAt: order.createdAt,
    file,
    turns: 0,
    replies: [],
    declines: [],
  };
}

/** Transition the owned projection in place; the caller owns activity, caching and I/O. */
export function applyThreadState(meta: ThreadMeta, env: ThreadEnvelope, addr: (id: string) => string | undefined, summarize: (body: string) => string): void {
  const ev = env.event;
  const setTargetState = (agentId: string, state: TargetState, onlyUpgrade = false) => {
    const list = (meta.targetStates ??= []);
    const entry = list.find((x) => x.agentId === agentId);
    // r56: record the address while the target is known, so it still reads by name once removed.
    const address = entry?.address ?? addr(agentId);
    if (!entry) list.push({ agentId, state, ...(address ? { address } : {}) });
    else {
      if (!onlyUpgrade || entry.state === "pending") entry.state = state;
      if (address && !entry.address) entry.address = address;
    }
  };
  if (ev.type === "order.created" || ev.type === "order.replaced") {
    // A new turn: the Thread now reflects this Order. The title stays on the
    // first question so a multi-turn Thread is still recognisable in list views.
    if (ev.order.turn < meta.turns) return;
    if (ev.order.orderId !== meta.orderId || meta.turns === 0) {
      const firstTurn = meta.turns === 0;
      const askers = [askingAgent(meta), askingAgent(ev.order)];
      // Round 193: an edit of the question the title shows moves the title with it.
      const editsTitle = ev.type === "order.replaced" && ev.previousOrderId === meta.orderId && meta.summaryTurn === meta.turns;
      meta.orderId = ev.order.orderId;
      // v4-20: the owner of this turn's Order, persisted (knownOrders is in memory and trimmed).
      meta.orderHost = ev.order.from.host;
      // A later round of linked work can belong to a later Order of the same parent Thread.
      if (ev.order.parentOrderId && ev.order.parentThreadId && ev.order.parentThreadId === meta.parentThreadId) meta.parentOrderId = ev.order.parentOrderId;
      meta.turns = Math.max(meta.turns + 1, ev.order.turn);
      if (firstTurn || editsTitle) {
        meta.summary = summarize(ev.order.body);
        meta.summaryTurn = ev.order.turn;
      }
      for (const a of ev.order.attachments ?? []) {
        const list = (meta.attachments ??= []);
        if (list.length < MAX_META_ATTACHMENTS && !list.some((x) => x.id === a.id)) list.push(a);
      }
      if (ev.type === "order.replaced" && ev.unstarted) meta.editedTurns = (meta.editedTurns ?? 0) + 1;
      meta.turnStartedAt = ev.order.createdAt;
      meta.firstReplyAt = undefined;
      meta.origin = ev.order.origin;
      meta.via = ev.order.via;
      meta.provenanceVerified = ev.order.provenanceVerified;
      if (ev.order.personSent) meta.personSent = true; else delete meta.personSent;
      if (ev.order.task) meta.task = ev.order.task; else delete meta.task;
      meta.reason = undefined;
      meta.router = undefined;
      if (ev.order.to) meta.to = ev.order.to.slice(0, 200); else delete meta.to;
      meta.routingDowngraded = undefined;
      meta.status = "routing";
      // r57: keep the names of this turn's parties before the per-turn lists reset.
      if (!firstTurn) {
        const earlier = new Map((meta.earlierAddresses ?? []).map((e) => [e.agentId, e.address]));
        // Refresh the position of a party seen again, so the bound evicts the least recent first.
        for (const [agentId, address] of recordedAddresses({ ...meta, earlierAddresses: undefined })) { earlier.delete(agentId); earlier.set(agentId, address); }
        // Round 198: Agents that asked took part too; `from` stays the first turn's, `via` is the latest one's.
        for (const asker of askers) if (asker && asker.id !== meta.from.id) { earlier.delete(asker.id); earlier.set(asker.id, asker.address); }
        const kept = [...earlier].slice(-MAX_EARLIER_ADDRESSES).map(([agentId, address]) => ({ agentId, address }));
        if (kept.length) meta.earlierAddresses = kept;
      }
      meta.replies = [];
      meta.declines = [];
      meta.targetStates = [];
      meta.closedAt = undefined;
      meta.finalReplyAt = undefined;
      meta.resultPending = undefined;
      meta.closedChildren = undefined;
      meta.finalReplyChildren = undefined;
      meta.reportedChildren = undefined;
      // A replacement, or (v14 L9) a creation whose route was known, carries the route itself.
      const route = eventRoute(ev);
      if (route) {
        meta.mode = route.decision.mode;
        meta.reason = route.decision.reason;
        meta.router = route.decision.router;
        if (route.decision.downgraded) meta.routingDowngraded = true;
        else meta.routingDowngraded = undefined;
        meta.status = "delivering";
        for (const id of route.decision.targets) {
          if (!meta.targets.includes(id)) meta.targets.push(id);
          setTargetState(id, "pending");
        }
      }
    }
    return;
  }
  // Late events from an earlier turn are recorded but do not change the Thread's state.
  if (env.orderId !== meta.orderId) return;
  switch (ev.type) {
    case "order.routed":
      meta.mode = ev.decision.mode;
      meta.reason = ev.decision.reason;
      meta.router = ev.decision.router;
      if (ev.decision.downgraded) meta.routingDowngraded = true;
      else meta.routingDowngraded = undefined;
      for (const id of ev.decision.targets) if (!meta.targets.includes(id)) meta.targets.push(id);
      for (const id of ev.decision.targets) setTargetState(id, "pending");
      meta.status = "delivering";
      break;
    case "order.delivered":
      if (meta.closedAt !== undefined) break;
      if (!meta.targets.includes(ev.agentId)) meta.targets.push(ev.agentId);
      setTargetState(ev.agentId, "pending");
      break;
    case "order.acked":
    case "order.started": {
      if (meta.status === "delivering" || meta.status === "routing") meta.status = "working";
      if (meta.clarification && meta.turns > 1 && ev.agentId === meta.from.id) meta.clarification.acknowledged = true;
      setTargetState(ev.agentId, "acked", true);
      if (ev.type === "order.acked" || meta.closedAt !== undefined) break;
      // A target that gave up meanwhile stays what it is.
      const target = meta.targetStates!.find((x) => x.agentId === ev.agentId)!;
      if (target.state === "acked") target.startedAt = env.at;
      break;
    }
    case "order.replied":
    case "order.overridden":
    case "order.final-accepted": {
      const reply = orderReplyView(ev);
      if (!reply) break;
      if (!reply.final && reply.queued) {
        const target = meta.targetStates?.find((x) => x.agentId === reply.agentId);
        if (target) delete target.startedAt;
        break;
      }
      meta.firstReplyAt ??= env.at;
      // #237: remember when this Order last answered (an operator override included: a person
      // closing the loop is also a result). A reply after all child work is a report.
      if (reply.final) {
        meta.finalReplyAt = env.at;
        // Round 97: which children's closes this answer came after, by event order.
        meta.finalReplyChildren = [...(meta.closedChildren ?? [])];
        // Round 120 (#304): the producer's explicit "no result yet" rides the latest turn only.
        if (reply.resultPending && meta.reportedOrderId !== env.orderId && meta.status !== "cancelled" && meta.status !== "failed") {
          meta.resultPending = true;
        }
      }
      if (reply.final) {
        // Round 96: a final answer recorded after this turn closed is marked, because the close's
        // millisecond cannot tell it apart (the last answer closes the turn in the same callback).
        pushBounded(meta.replies, { agentId: reply.agentId, address: addr(reply.agentId), text: reply.text.slice(0, 600), at: env.at, ...(reply.source ? { source: reply.source } : {}), ...(meta.closedAt !== undefined ? { late: true } : {}) }, MAX_META_REPLIES);
        if (meta.closedAt === undefined) setTargetState(reply.agentId, ev.type === "order.overridden" ? "overridden" : "replied");
        // #332 (Round 170): a member that had not answered when the turn closed answers late; it
        // replied. A decided state (declined, failed, overridden) is not rewritten.
        else if (LATE_ANSWER_UPGRADES.has(meta.targetStates?.find((x) => x.agentId === reply.agentId)?.state ?? "pending")) setTargetState(reply.agentId, "replied");
      }
      break;
    }
    case "order.declined":
      // A grace skip is not a decline: with a late reply the same agent would sit in both lists (#101).
      // r55: `unavailable` (waiting at a dialog, timed out, shutting down) is not "this is not mine".
      if (!ev.skipped) pushBounded(meta.declines, { agentId: ev.agentId, address: addr(ev.agentId), reason: ev.reason.slice(0, 300), at: env.at, ...(ev.unavailable ? { unavailable: true, ...(typeof ev.started === "boolean" ? { started: ev.started } : {}) } : {}) }, MAX_META_DECLINES);
      setTargetState(ev.agentId, ev.skipped ? "skipped" : "declined");
      break;
    case "order.failed":
      if (ev.agentId) setTargetState(ev.agentId, "failed");
      break;
    case "order.closed":
      meta.status = ev.status;
      meta.closedAt = env.at;
      // #332 (Round 170): the one place that says "had not answered when this closed". A `done`
      // close ends the wait at the first answer (plus grace); a member that acknowledged and is
      // still without a final is unanswered, not skipped. Its answer may still arrive (see above).
      if (ev.status === "done") for (const entry of meta.targetStates ?? []) if (entry.state === "acked") entry.state = "unanswered";
      if (ev.status !== "done") meta.resultPending = undefined;
      break;
    case "subthread.closed": {
      const list = (meta.closedChildren ??= []);
      const child = ev.childOrderId ?? ev.childThreadId;
      if (!list.includes(child)) pushBounded(list, child, MAX_CLOSED_CHILDREN);
      break;
    }
    case "order.reported": {
      meta.reportedOrderId = env.orderId;
      meta.reportedAt = env.at;
      meta.reportedChildren = env.host === (meta.orderHost ?? meta.from.host) ? [...(meta.closedChildren ?? [])] : undefined;
      // Round 120 (#304): the promised report arrived; the result is no longer pending.
      if (env.orderId === meta.orderId) meta.resultPending = undefined;
      // #292: the conclusion itself, not only the fact that one exists. Bounded in the row; the
      // whole text stays in the journal (`cafe thread`, `--order`).
      meta.finalReport = reportPreview(env, ev, meta.status === "cancelled", addr(ev.agentId));
      break;
    }
  }
}
