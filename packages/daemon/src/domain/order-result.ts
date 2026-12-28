import { linkedChildOutcome, orderReplyView, relayUnverified, projectTaskStatus, unresolvedAcceptedReply, type ChildFact, type OrderFailureEvidence, type OrderFailurePreview, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";

const FAILURE_LIMIT = 32;
const FAILURE_REASON_LIMIT = 1024;

function failurePreview(events: readonly ThreadEnvelope[], threadId: string, orderId: string): OrderFailurePreview {
  const failures: OrderFailureEvidence[] = [];
  let partial = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const { threadId: t, orderId: o, event, eventId, at } = events[i]!;
    if (t !== threadId || o !== orderId || (event.type !== "order.failed" && (event.type !== "order.declined" || event.skipped))) continue;
    if (failures.length === FAILURE_LIMIT) { partial = true; break; }
    const clipped = event.reason.length > FAILURE_REASON_LIMIT;
    partial ||= clipped;
    const evidence = { eventId, at, reason: clipped ? `${event.reason.slice(0, FAILURE_REASON_LIMIT).replace(/[\uD800-\uDBFF]$/, "")}…` : event.reason,
      ...(event.unavailable ? { unavailable: true as const } : {}) };
    if (event.type === "order.failed") failures.push({ ...evidence, type: event.type, ...(event.agentId !== undefined ? { agentId: event.agentId } : {}) });
    else failures.push({ ...evidence, type: event.type, agentId: event.agentId,
      ...(event.unavailable && typeof event.started === "boolean" ? { started: event.started } : {}) });
  }
  return failures.length ? { failures: failures.reverse(), ...(partial ? { failuresPartial: true as const } : {}) } : {};
}

/** The linked children of exactly this Order, in the reader's existing selection and order. */
export interface OrderResultProjectionArgs {
  threadId: string;
  orderId: string;
  /** The exact Order's metadata; the result view never inherits a later turn. */
  meta: ThreadMeta;
  /** One read of this Order's journal window, oldest first. Read by the adapter, not here. */
  events: ThreadEnvelope[];
  /** Present only for an authorized caller; enables declines and supplies their address fallback. */
  authorized?: ThreadMeta;
  /** Lazily read once, in the adapter's existing order (its summary pass has a side effect there). */
  children: () => ThreadMeta[];
  /** Live registry address only: a reply never falls back to a recorded address. */
  replyAddress: (agentId: string) => string | undefined;
  /** Registry, then addresses the Thread recorded (a removed member), from the authorized meta. */
  declineAddress: (agentId: string, authorized: ThreadMeta) => { address?: string };
  /**
   * E4 (#350): whether this caller may see one linked child. The observer read scopes children to
   * its own channels; the asker paths pass no filter. A filtered-out child is counted, not named.
   */
  childVisible?: (child: ThreadMeta) => boolean;
}

export const CHILD_FACTS_LIMIT = 50;

/** Keep the observations needing attention first, preserving read order within each group. */
export function childFacts(children: readonly ThreadMeta[], threadId: string, orderId: string, visible?: (child: ThreadMeta) => boolean): { children: ChildFact[]; partial: boolean } {
  const issues: ChildFact[] = [];
  const other: ChildFact[] = [];
  let count = 0;
  let hidden = false;
  for (const child of children) {
    if (child.parentThreadId !== threadId || child.parentOrderId !== orderId || (child.clarification && child.turns <= 1)) continue;
    if (visible && !visible(child)) { hidden = true; continue; }
    count++;
    const outcome = linkedChildOutcome(child);
    const bucket = outcome === "failed" || outcome === "silent" ? issues : other;
    if (bucket.length < CHILD_FACTS_LIMIT) bucket.push({ threadId: child.threadId, orderId: child.orderId, status: child.status, outcome });
  }
  return { children: [...issues, ...other.slice(0, CHILD_FACTS_LIMIT - issues.length)], partial: hidden || count > CHILD_FACTS_LIMIT };
}

/**
 * The exact Order result view shared by the HTTP, Agent and Observer readers (#319). It assembles
 * facts only: authorization, source-file binding, catch-up and journal I/O stay in the Daemon adapter.
 */
export function projectOrderResult(args: OrderResultProjectionArgs) {
  const { threadId, orderId, meta, events, authorized } = args;
  let evidencePartial = false;
  // #332 (Round 170): a final after this Order's close (in append order) is still its author's
  // answer; `late` tells it apart for a caller that only waited for the first.
  let closed = false;
  const replies = events.flatMap((env) => {
    const { event, at, eventId } = env;
    // The Order's own close, or the replacement that closes it (as `orderCloseView` reads it).
    if ((event.type === "order.closed" && env.orderId === orderId) || (event.type === "order.replaced" && event.previousOrderId === orderId)) closed = true;
    if (unresolvedAcceptedReply(event)) { evidencePartial = true; return []; }
    const reply = orderReplyView(event);
    if (!reply?.final) return [];
    const address = args.replyAddress(reply.agentId);
    return [{ agentId: reply.agentId, ...(address ? { address } : {}), eventId, text: reply.text, at, final: true as const, ...(reply.source ? { source: reply.source } : {}), ...(reply.resultPending ? { resultPending: true as const } : {}), ...(closed ? { late: true as const } : {}) }];
  });
  const reports = events.flatMap(({ event }) =>
    event.type === "order.reported" ? [{ agentId: event.agentId, text: event.text }] : [],
  );
  // The last final in append order, not the greatest timestamp; `at` 0 is a real value.
  const finalReplyAt = replies.at(-1)?.at ?? meta.finalReplyAt;
  // The first accepted final can declare a pending result. A report fulfills the declaration.
  const resultPending = meta.status === "done" && reports.length === 0 && replies[0]?.resultPending === true;
  // The adapter's child read may have a side effect, so take it exactly once for both projections.
  const children = args.children();
  const reportedAt = events.findLast(({ event }) => event.type === "order.reported")?.at;
  // `linkedOpen` is only a historical lower bound. It can disprove completeness but cannot prove it.
  const close = events.findLast((env) => env.threadId === threadId && env.orderId === orderId && env.event.type === "order.closed");
  const linkedOpen = close?.event.type === "order.closed" ? close.event.linkedOpen : undefined;
  const markers = childClosesByOrder(events, meta);
  const linked = children.filter((c) => c.parentThreadId === threadId && c.parentOrderId === orderId);
  const visibleChildren = new Set(linked.filter((c) => !c.clarification || c.turns > 1).map((c) => c.threadId));
  const historicMissing = events.some(({ event }) => event.type === "subthread.closed" && !visibleChildren.has(event.childThreadId));
  const missing = (linkedOpen ?? 0) > linked.filter((c) => !c.clarification).length || historicMissing;
  const status = projectTaskStatus({ ...meta, finalReplyAt, ...(reportedAt !== undefined ? { reportedOrderId: orderId, reportedAt } : {}), resultPending: resultPending ? true : undefined, ...markers }, children, missing || children.length >= 10_001);
  const taskStatus = status ?? (missing && meta.status === "done" ? "unknown" : undefined);
  // E4 (#350): the linked children this caller may see, named only when the outcome needs attention.
  // The aggregate `taskStatus` above still uses the full list, so visibility never changes it.
  const facts = childFacts(children, threadId, orderId, args.childVisible);
  const childrenPartial = missing || facts.partial || children.length >= 10_001;
  // r55 (#291): who asked and what, from the same read (the HTTP view prints it; agent RPCs ignore it).
  const created = events.find(({ event }) => (event.type === "order.created" || event.type === "order.replaced") &&
    event.order.threadId === threadId && event.order.orderId === orderId)?.event;
  const creation = created?.type === "order.created" || created?.type === "order.replaced" ? created.order : undefined;
  const order = creation ? {
    from: creation.from.address,
    body: creation.body,
    ...(relayUnverified(creation)
      ? { unverifiedRelay: creation.via?.address ?? creation.from.address } : {}),
  } : undefined;
  // WS readers already project their own authorized declines; only HTTP readers need this preview.
  const failure = authorized ? undefined : failurePreview(events, threadId, orderId);
  const result = { status: meta.status, taskStatus, finalReplyAt, replies, reports, ...failure, ...(evidencePartial ? { evidencePartial: true as const } : {}), ...(facts.children.length ? { children: facts.children } : {}), ...(childrenPartial ? { childrenPartial: true as const } : {}), ...(resultPending ? { resultPending: true as const } : {}), ...(linkedOpen !== undefined ? { linkedOpen } : {}), ...(order ? { order } : {}) };
  const declines = authorized
    ? events.flatMap(({ event }) =>
      event.type === "order.declined" ? [{ agentId: event.agentId, ...args.declineAddress(event.agentId, authorized), reason: event.reason, ...(event.unavailable ? { unavailable: true as const, ...(typeof event.started === "boolean" ? { started: event.started } : {}) } : {}) }] : [])
    : [];
  return { result, declines };
}

/**
 * Round 97: the child Orders whose `subthread.closed` this Order's window recorded, and those recorded
 * before its last final reply, by event order (see `taskReported`). A window without a final keeps
 * the metadata's own markers.
 */
function childClosesByOrder(events: ThreadEnvelope[], meta: ThreadMeta): Pick<ThreadMeta, "closedChildren" | "finalReplyChildren" | "reportedChildren"> {
  const closed = new Set<string>();
  let beforeFinal = meta.finalReplyChildren;
  let beforeReport = meta.reportedChildren;
  for (const { event, host } of events) {
    if (event.type === "subthread.closed") closed.add(event.childOrderId ?? event.childThreadId);
    else if (event.type === "order.reported") beforeReport = host === (meta.orderHost ?? meta.from.host) ? [...closed] : undefined;
    else if (orderReplyView(event)?.final) beforeFinal = [...closed];
  }
  return { closedChildren: closed.size ? [...closed] : meta.closedChildren, finalReplyChildren: beforeFinal, reportedChildren: beforeReport };
}
