import { orderReplyView, type ThreadEnvelope } from "@cafe/protocol";

/**
 * Round 83 S3: the pure part of the derived order-facts projection.
 *
 * One journal event in, one row change out. No I/O here — `Store` owns the tables and the timing.
 * Keeping the fold pure is what lets the same code run on the live append path and on a rebuild
 * from journal bytes, so "the projection equals a replay" is a property of construction rather
 * than of two implementations agreeing by luck.
 */

/** The `order_facts` row for one Order; absent fields mean "no such fact yet". */
export interface OrderFactRow {
  orderId: string;
  threadId: string;
  host?: string;
  creationEventId?: string;
  creationAt?: number;
  creationOffset?: number;
  finalReplyEventId?: string;
  finalReplyAt?: number;
  finalReplyOffset?: number;
  hasReport: boolean;
  closeEventId?: string;
  closeStatus?: string;
  closeAt?: number;
  closeOffset?: number;
  replacedByEventId?: string;
  replacedByOrderId?: string;
  replacedByOffset?: number;
}

/** The `order_deliveries` row for (Order, agent, host). */
export interface OrderDeliveryRow {
  orderId: string;
  agentId: string;
  host: string;
  deliveredEventId?: string;
  deliveredAt?: number;
  deliveredOffset?: number;
  protectedIdentity: boolean;
  lastReplyEventId?: string;
  lastReplyAt?: number;
  lastReplyOffset?: number;
}

export interface FoldTarget {
  /** Byte offset in the journal where the event that carries `eventId` begins. */
  offsetOf(eventId: string): number | undefined;
  /** Read the current row (undefined when absent). */
  facts(orderId: string): OrderFactRow | undefined;
  delivery(orderId: string, agentId: string, host: string): OrderDeliveryRow | undefined;
  /** Write a row back; the caller persists it in the same transaction as the byte cursor. */
  putFacts(row: OrderFactRow): void;
  putDelivery(row: OrderDeliveryRow): void;
  /** A child Thread was closed into its parent (`subthread.closed`). */
  putSubthreadClosed(childThreadId: string, parentThreadId: string, eventId: string, at: number): void;
}

const isCreation = (env: ThreadEnvelope): boolean => env.event.type === "order.created" || env.event.type === "order.replaced";

/**
 * Apply one event to the projection. Last-wins: every fact is replaced by a newer one, never merged.
 * The fold never invents an Order: a row is created only from a creation event or from an event that
 * names an Order the projection already knows (so a stray reply cannot fabricate state).
 */
export function foldOrderFacts(env: ThreadEnvelope, target: FoldTarget): void {
  const event = env.event;

  if (isCreation(env)) {
    if (event.type !== "order.created" && event.type !== "order.replaced") return;
    const current = target.facts(env.orderId) ?? { orderId: env.orderId, threadId: env.threadId, hasReport: false };
    target.putFacts({
      ...current,
      threadId: env.threadId,
      host: env.host,
      creationEventId: env.eventId,
      creationAt: env.at,
      creationOffset: target.offsetOf(env.eventId),
    });
    if (event.type === "order.replaced" && event.previousOrderId) {
      const previous = target.facts(event.previousOrderId);
      if (previous) {
        target.putFacts({ ...previous, replacedByEventId: env.eventId, replacedByOrderId: env.orderId, replacedByOffset: target.offsetOf(env.eventId) });
      }
    }
    // The replacement is itself a creation for the new Order, already written above.
    return;
  }

  if (event.type === "order.delivered") {
    const existing = target.delivery(env.orderId, event.agentId, env.host);
    target.putDelivery({
      orderId: env.orderId,
      agentId: event.agentId,
      host: env.host,
      deliveredEventId: env.eventId,
      deliveredAt: env.at,
      deliveredOffset: target.offsetOf(env.eventId),
      protectedIdentity: event.protectedIdentity === true || existing?.protectedIdentity === true,
      ...(existing?.lastReplyEventId ? { lastReplyEventId: existing.lastReplyEventId, lastReplyAt: existing.lastReplyAt, lastReplyOffset: existing.lastReplyOffset } : {}),
    });
    return;
  }

  const reply = orderReplyView(env.event);
  if (reply?.final) {
    const existing = target.delivery(env.orderId, reply.agentId, env.host);
    if (existing) {
      target.putDelivery({ ...existing, lastReplyEventId: env.eventId, lastReplyAt: env.at, lastReplyOffset: target.offsetOf(env.eventId) });
    } else {
      // A final reply for an agent with no recorded delivery here: still a real fact, but it must not
      // claim a delivery happened. Record it with no deliveredEventId.
      target.putDelivery({ orderId: env.orderId, agentId: reply.agentId, host: env.host, protectedIdentity: false, lastReplyEventId: env.eventId, lastReplyAt: env.at, lastReplyOffset: target.offsetOf(env.eventId) });
    }
  }

  const facts = target.facts(env.orderId);
  if (!facts) return;
  if (env.event.type === "order.reported") {
    target.putFacts({ ...facts, hasReport: true });
  } else if (reply?.final) {
    target.putFacts({ ...facts, finalReplyEventId: env.eventId, finalReplyAt: env.at, finalReplyOffset: target.offsetOf(env.eventId) });
  } else if (env.event.type === "order.closed") {
    target.putFacts({ ...facts, closeEventId: env.eventId, closeStatus: env.event.status, closeAt: env.at, closeOffset: target.offsetOf(env.eventId) });
  } else if (env.event.type === "subthread.closed") {
    target.putSubthreadClosed(env.event.childThreadId, env.threadId, env.eventId, env.at);
  }
}