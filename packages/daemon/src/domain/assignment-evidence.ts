import { canonicalJson, type OrderAssignmentReference, type ThreadEnvelope } from "@cafe/protocol";

type HostOrigin = Pick<ThreadEnvelope, "host" | "eventHostId">;

/** A legacy slug alone is not authenticated owner evidence. */
export function isRecordedOwner(event: HostOrigin, creation: HostOrigin): boolean {
  return !!creation.eventHostId && event.eventHostId === creation.eventHostId && event.host === creation.host;
}

/**
 * #376 §3.2: whether a creation the Root relays is the creation this Host already holds for that
 * Order. The original scaffold stored a relayed copy as `<orderId>:created` (no `eventHostId`, no
 * route, the Order as relayed, which may differ in fields added later): it is recognised by its
 * shape and matched on the Order's identity. Otherwise the Orders themselves must be equal.
 */
export function sameCreation(held: ThreadEnvelope, incoming: ThreadEnvelope): boolean {
  const a = held.event;
  const b = incoming.event;
  if (a.type !== b.type || (a.type !== "order.created" && a.type !== "order.replaced") || (b.type !== "order.created" && b.type !== "order.replaced")) return false;
  if (held.orderId !== incoming.orderId || held.threadId !== incoming.threadId) return false;
  if (held.eventId === `${held.orderId}:created` && !held.eventHostId) {
    return a.order.from.host === b.order.from.host && a.order.createdAt === b.order.createdAt;
  }
  return canonicalJson(a.order) === canonicalJson(b.order);
}

export function isAssignedOrigin(
  event: Pick<ThreadEnvelope, "threadId" | "eventHostId">,
  agentId: string,
  record: { threadId: string; assignment: Pick<OrderAssignmentReference, "targetAgentId" | "targetHostId"> },
): boolean {
  return record.threadId === event.threadId && record.assignment.targetAgentId === agentId &&
    record.assignment.targetHostId === event.eventHostId;
}

/** The caller already selected the newest journal row with the matching replyEventId. #319 v17 §3.B:
 * the decision may name its answer instead of copying it, so text/attachments are compared only when
 * the decision carries them (new rows do not; rows written before protocol 6 do). */
export function matchesAcceptedReply(decision: ThreadEnvelope, source: ThreadEnvelope): boolean {
  const { event } = decision;
  const reply = source.event;
  if (event.type !== "order.final-accepted" || source.orderId !== decision.orderId || source.threadId !== decision.threadId) return false;
  if (reply.type !== "order.replied" || !reply.final || !reply.awaitingOwner || reply.auditOnly) return false;
  if (reply.agentId !== event.agentId || reply.assignmentId !== event.assignmentId) return false;
  if (typeof event.text === "string" && reply.text !== event.text) return false;
  if (event.resultPending && !reply.resultPending) return false;
  // Review CRITICAL: a protocol-6 decision carries no attachments, so an answer WITH files must not
  // fail the proof on `undefined !== [...]`. Compare only what the decision states (as with `text`).
  if (Array.isArray(event.attachments) && canonicalJson(reply.attachments) !== canonicalJson(event.attachments)) return false;
  return true;
}
