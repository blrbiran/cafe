import { canonicalJson, type OrderAssignmentReference, type ThreadEnvelope } from "@cafe/protocol";

type HostOrigin = Pick<ThreadEnvelope, "host" | "eventHostId">;

/** A legacy slug alone is not authenticated owner evidence. */
export function isRecordedOwner(event: HostOrigin, creation: HostOrigin): boolean {
  return !!creation.eventHostId && event.eventHostId === creation.eventHostId && event.host === creation.host;
}

export function isAssignedOrigin(
  event: Pick<ThreadEnvelope, "threadId" | "eventHostId">,
  agentId: string,
  record: { threadId: string; assignment: Pick<OrderAssignmentReference, "targetAgentId" | "targetHostId"> },
): boolean {
  return record.threadId === event.threadId && record.assignment.targetAgentId === agentId &&
    record.assignment.targetHostId === event.eventHostId;
}

/** The caller already selected the newest journal row with the matching replyEventId. */
export function matchesAcceptedReply(decision: ThreadEnvelope, source: ThreadEnvelope): boolean {
  const { event } = decision;
  const reply = source.event;
  return event.type === "order.final-accepted" && source.orderId === decision.orderId && source.threadId === decision.threadId &&
    reply.type === "order.replied" && reply.final && !!reply.awaitingOwner && !reply.auditOnly &&
    reply.agentId === event.agentId && reply.assignmentId === event.assignmentId && reply.text === event.text &&
    canonicalJson(reply.attachments) === canonicalJson(event.attachments);
}
