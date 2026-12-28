import type { ChildFact, ThreadMeta } from "./index.ts";

/**
 * #319 v18 §3.B.5: the "still running" status predicate, dependency-free so the web UI can import it
 * without pulling zod into its bundle (the trap recorded in the handoff). The Daemon, CLI, Web and
 * pi/omp extension used to spell the three statuses out by hand; `tests/status-predicate.test.ts`
 * pins the one function and the call sites.
 */
export const OPEN_STATUSES = ["routing", "delivering", "working"] as const;

/** Whether a Thread is still running: routing, delivering, or working. */
export function isOpenStatus(status: string | undefined): boolean {
  return status === "routing" || status === "delivering" || status === "working";
}

/** What the child's current Order recorded. A late reply or report does not reverse a cancellation. */
export function linkedChildOutcome(child: Pick<ThreadMeta, "status" | "orderId" | "reportedOrderId" | "finalReport" | "replies" | "finalReplyAt" | "resultPending" | "taskStatus">): ChildFact["outcome"] {
  if (child.status === "cancelled") return "cancelled";
  if (isOpenStatus(child.status) || child.taskStatus === "working") return "open";
  if (child.resultPending || child.taskStatus === "awaiting_report") return "awaiting_report";
  if (child.reportedOrderId === child.orderId || child.finalReport?.orderId === child.orderId) return "reported";
  if (child.status === "failed") return "failed";
  if (child.finalReplyAt !== undefined || child.replies.some((reply) => !reply.late)) return "replied";
  return "silent";
}
