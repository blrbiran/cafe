import type { ThreadEnvelope, ThreadEventBody } from "@cafe/protocol";

/** Exact close evidence. A replacement closes its previous Order in views, not in the journal. */
export function orderCloseView(env: ThreadEnvelope, orderId: string): ThreadEnvelope | undefined {
  if (env.event.type === "order.closed" && env.orderId === orderId) return env;
  if (env.event.type === "order.replaced" && env.event.previousOrderId === orderId) {
    return { ...env, eventId: `${env.eventId}:previous`, orderId, event: { type: "order.closed", status: "cancelled", replacedBy: env.orderId } };
  }
  return undefined;
}

/** The caller has already verified ingress and looked up the exact Order's close. */
export function allowsEventAfterClose(
  { event, at, eventHostId }: Pick<ThreadEnvelope, "event" | "at" | "eventHostId">,
  close: Pick<ThreadEnvelope, "at" | "eventHostId">,
  authenticatedReplay: boolean,
): boolean {
  switch (event.type) {
    case "subthread.closed":
    case "order.reported":
      return true;
    case "order.replied":
      return event.final;
    case "order.final-accepted":
      // #332 (Round 170): the owner (the Host that wrote the close) accepts a late final after its
      // close as well; a replica takes the owner's acceptance on the same identity.
      return eventHostId !== undefined && close.eventHostId === eventHostId;
    case "order.delivered":
      return authenticatedReplay && !!event.assignmentId;
    default:
      return false;
  }
}

/** Journal eligibility only. It does not imply that a legacy append occurs or commits. */
export function prepareEventDisposition(event: ThreadEventBody, targetAlreadyFailed: boolean): "skip" | "live-only" | "persist" {
  if (targetAlreadyFailed && (event.type === "order.acked" || event.type === "order.started" || event.type === "order.heartbeat" ||
      event.type === "order.declined" || event.type === "order.failed")) return "skip";
  return event.type === "order.heartbeat" ? "live-only" : "persist";
}
