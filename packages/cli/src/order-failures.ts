import { declineStartedNote } from "@cafe/protocol";
import type { OrderFailureEvent, OrderFailureEvidence } from "@cafe/protocol/views";

/** One rendering for recorded failures; event IDs, not reason text, identify repeated facts. */
export function failureNote(event: OrderFailureEvent, address: (agentId?: string) => string): string {
  if (event.type === "order.failed") return `${event.agentId ? address(event.agentId) : "the question"} failed: ${event.reason}`;
  return event.skipped ? `${address(event.agentId)} did not answer before the deadline` : `${address(event.agentId)} declined: ${event.reason}${declineStartedNote(event)}`;
}

export function unseenFailures(failures: readonly OrderFailureEvidence[] | undefined, seen: ReadonlySet<string>): OrderFailureEvidence[] {
  return failures?.filter((event) => !seen.has(event.eventId)) ?? [];
}

export function failureGapNote(partial?: true): string | undefined {
  return partial ? "Some failure evidence was omitted from this bounded result. Read the exact Thread event page for the full history." : undefined;
}
