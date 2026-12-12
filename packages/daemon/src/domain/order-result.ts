import { orderReplyView, projectTaskStatus, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";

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
}

/**
 * The exact Order result view shared by the HTTP, Agent and Observer readers (#319). It assembles
 * facts only: authorization, source-file binding, catch-up and journal I/O stay in the Daemon adapter.
 */
export function projectOrderResult(args: OrderResultProjectionArgs) {
  const { threadId, orderId, meta, events, authorized } = args;
  const replies = events.flatMap(({ event, at, eventId }) => {
    const reply = orderReplyView(event);
    if (!reply?.final) return [];
    const address = args.replyAddress(reply.agentId);
    return [{ agentId: reply.agentId, ...(address ? { address } : {}), eventId, text: reply.text, at, final: true as const, ...(reply.source ? { source: reply.source } : {}), ...(reply.resultPending ? { resultPending: true as const } : {}) }];
  });
  const reports = events.flatMap(({ event }) =>
    event.type === "order.reported" ? [{ agentId: event.agentId, text: event.text }] : [],
  );
  // The last final in append order, not the greatest timestamp; `at` 0 is a real value.
  const finalReplyAt = replies.at(-1)?.at ?? meta.finalReplyAt;
  // The first accepted final can declare a pending result. A report fulfills the declaration.
  const resultPending = meta.status === "done" && reports.length === 0 && replies[0]?.resultPending === true;
  const taskStatus = projectTaskStatus({ ...meta, finalReplyAt, ...(reports.length ? { reportedOrderId: orderId } : {}), resultPending: resultPending ? true : undefined, ...childClosesByOrder(events, meta) }, args.children(), false);
  // r55 (#291): who asked and what, from the same read (the HTTP view prints it; agent RPCs ignore it).
  const created = events.find(({ event }) => (event.type === "order.created" || event.type === "order.replaced") &&
    event.order.threadId === threadId && event.order.orderId === orderId)?.event;
  const order = created?.type === "order.created" || created?.type === "order.replaced"
    ? { from: created.order.from.address, body: created.order.body } : undefined;
  // #336: keep the exact Order's recorded close separate from current task progress.
  const close = events.findLast((env) => env.threadId === threadId && env.orderId === orderId && env.event.type === "order.closed");
  const linkedOpen = close?.event.type === "order.closed" ? close.event.linkedOpen : undefined;
  const result = { status: meta.status, taskStatus, finalReplyAt, replies, reports, ...(resultPending ? { resultPending: true as const } : {}), ...(linkedOpen !== undefined ? { linkedOpen } : {}), ...(order ? { order } : {}) };
  const declines = authorized
    ? events.flatMap(({ event }) =>
      event.type === "order.declined" ? [{ agentId: event.agentId, ...args.declineAddress(event.agentId, authorized), reason: event.reason, ...(event.unavailable ? { unavailable: true as const, ...(typeof event.started === "boolean" ? { started: event.started } : {}) } : {}) }] : [])
    : [];
  return { result, declines };
}

/**
 * Round 97: the children whose `subthread.closed` this Order's window recorded, and those recorded
 * before its last final reply, by event order (see `taskReported`). A window without a final keeps
 * the metadata's own markers.
 */
function childClosesByOrder(events: ThreadEnvelope[], meta: ThreadMeta): Pick<ThreadMeta, "closedChildren" | "finalReplyChildren"> {
  const closed: string[] = [];
  let beforeFinal: string[] | undefined;
  for (const { event } of events) {
    if (event.type === "subthread.closed") { if (!closed.includes(event.childThreadId)) closed.push(event.childThreadId); }
    else if (orderReplyView(event)?.final) beforeFinal = [...closed];
  }
  return beforeFinal ? { closedChildren: closed, finalReplyChildren: beforeFinal } : { closedChildren: meta.closedChildren, finalReplyChildren: meta.finalReplyChildren };
}
