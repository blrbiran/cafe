import { createHash } from "node:crypto";
import { orderReplyView, type ThreadEnvelope } from "@cafe/protocol";

/**
 * Round 85 (#319 Phase 1): the named-fact columns of the `events` row.
 *
 * Every read the daemon makes of a Thread is "the last event matching this predicate". Answering
 * that from SQL needs the predicate's fields as columns; keeping them in one pure function is what
 * makes the write path, the importer and the tests agree by construction rather than by review.
 *
 * Rules:
 * - A field is written only where the event type carries it; otherwise NULL. Nothing is inferred.
 * - `textHash` is the sha256 of the text, so a long reply does not become an index key.
 * - `1`/`0`/NULL rather than `true`/`false`/NULL: SQLite has no boolean, and "absent" must stay
 *   distinguishable from "false" (`overridden.final` false is a fact; a heartbeat has no `final`).
 *
 * The corresponding migration lives in `store.ts` (`ensureEventColumns`); a row whose columns do
 * not equal `eventColumns(parse(json))` is a bug, asserted under `CAFE_STRICT_COLUMNS`.
 */
export interface EventColumns {
  type: string;
  agentId: string | null;
  assignmentId: string | null;
  previousOrderId: string | null;
  targetAgentId: string | null;
  childThreadId: string | null;
  fromHost: string | null;
  clarificationRecipient: 1 | null;
  source: string | null;
  textHash: string | null;
  needsHuman: 1 | null;
  final: 0 | 1 | null;
  /**
   * Whether this row is a final answer a reader can show, by the same rule `orderReplyView` applies:
   * an `order.replied` that is not `auditOnly`/`awaitingOwner`, an `order.final-accepted` (always),
   * or an `order.overridden` with `final`. Indexed so the answer is one row, not a bounded walk.
   */
  finalAnswer: 1 | null;
  auditOnly: 1 | null;
  awaitingOwner: 1 | null;
  protected: 1 | null;
  status: string | null;
}

export function textHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** #319 v18 §3.B.5: built once; the per-event call used to allocate a Set every time. */
const AGENT_EVENTS = new Set([
  "order.delivered", "order.acked", "order.heartbeat", "order.replied", "order.final-accepted",
  "order.reported", "order.declined", "order.dispatch-failed", "order.failed",
]);

/** The columns for one envelope. The single source of truth for the mapping. */
export function eventColumns(env: ThreadEnvelope): EventColumns {
  const event = env.event as Record<string, unknown> & { type: string };
  const type = event.type;
  const base: EventColumns = {
    type,
    agentId: null,
    assignmentId: null,
    previousOrderId: null,
    targetAgentId: null,
    childThreadId: null,
    fromHost: null,
    clarificationRecipient: null,
    source: null,
    textHash: null,
    needsHuman: null,
    final: null,
    finalAnswer: null,
    auditOnly: null,
    awaitingOwner: null,
    protected: null,
    status: null,
  };
  const agentEvents = AGENT_EVENTS;
  if (agentEvents.has(type) && typeof event.agentId === "string") base.agentId = event.agentId;
  if (type === "order.assigned") {
    const assignment = event.assignment as { assignmentId?: unknown } | undefined;
    if (typeof assignment?.assignmentId === "string") base.assignmentId = assignment.assignmentId;
  } else if (agentEvents.has(type) && typeof event.assignmentId === "string") {
    base.assignmentId = event.assignmentId;
  }
  if (type === "order.replaced" && typeof event.previousOrderId === "string") base.previousOrderId = event.previousOrderId;
  if (type === "order.overridden" && typeof event.targetAgentId === "string") base.targetAgentId = event.targetAgentId;
  if (type === "subthread.closed" && typeof event.childThreadId === "string") base.childThreadId = event.childThreadId;
  if (type === "order.created" || type === "order.replaced") {
    const order = event.order as { from?: { host?: unknown }; needsHuman?: unknown } | undefined;
    if (typeof order?.from?.host === "string") base.fromHost = order.from.host;
    if (type === "order.created" && order?.needsHuman === true) base.needsHuman = 1;
  }
  if (type === "order.created") {
    // Only its presence matters: the predicate is `!!order.clarificationRecipient`.
    const order = event.order as { clarificationRecipient?: unknown } | undefined;
    if (order?.clarificationRecipient) base.clarificationRecipient = 1;
  }
  if ((type === "order.replied" || type === "order.reported") && typeof event.source === "string") base.source = event.source;
  if ((type === "order.replied" || type === "order.reported" || type === "order.overridden") && typeof event.text === "string") {
    base.textHash = textHash(event.text);
  }
  if (type === "order.replied" || type === "order.overridden") base.final = event.final === true ? 1 : 0;
  // `finalAnswer` is derived from the view, not from a single field, so it is the one column that is
  // computed rather than read. That is deliberate: it is the predicate every reader actually uses.
  const view = orderReplyView(env.event);
  if (view?.final === true && view.type === "order.replied") base.finalAnswer = 1;
  if (type === "order.replied") {
    if (event.auditOnly === true) base.auditOnly = 1;
    if (event.awaitingOwner === true) base.awaitingOwner = 1;
  }
  if (type === "order.delivered" && event.protectedIdentity === true) base.protected = 1;
  if ((type === "order.closed" || type === "subthread.closed") && typeof event.status === "string") base.status = event.status;
  return base;
}

/** Order in which the columns are stored; used by the insert statements and the migration. */
export const EVENT_COLUMN_NAMES = [
  "type", "agent_id", "assignment_id", "previous_order_id", "target_agent_id", "child_thread_id",
  "from_host", "clarification_recipient", "source", "text_hash", "needs_human", "final",
  "final_answer", "audit_only", "awaiting_owner", "protected", "status",
] as const;

/** The same columns as a positional array for a prepared statement. */
export function eventColumnValues(columns: EventColumns): Array<string | number | null> {
  return [
    columns.type, columns.agentId, columns.assignmentId, columns.previousOrderId, columns.targetAgentId,
    columns.childThreadId, columns.fromHost, columns.clarificationRecipient, columns.source, columns.textHash,
    columns.needsHuman, columns.final, columns.finalAnswer, columns.auditOnly, columns.awaitingOwner,
    columns.protected, columns.status,
  ];
}