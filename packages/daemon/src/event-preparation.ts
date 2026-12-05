import type { ThreadEnvelope, ThreadEventBody } from "@cafe/protocol";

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
      return authenticatedReplay && eventHostId !== undefined && close.eventHostId === eventHostId && at <= close.at;
    case "order.delivered":
      return authenticatedReplay && !!event.assignmentId;
    default:
      return false;
  }
}

/** Journal eligibility only. It does not imply that a legacy append occurs or commits. */
export function prepareEventDisposition(event: ThreadEventBody, targetAlreadyFailed: boolean): "skip" | "live-only" | "persist" {
  if (targetAlreadyFailed && (event.type === "order.acked" || event.type === "order.heartbeat" ||
      event.type === "order.declined" || event.type === "order.failed")) return "skip";
  return event.type === "order.heartbeat" ? "live-only" : "persist";
}
