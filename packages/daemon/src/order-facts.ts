import { orderReplyView, type ThreadEnvelope } from "@cafe/protocol";
import type { Store, OrderResultMarkers } from "./store.ts";

/**
 * Round 83: the named facts the daemon actually asks of a Thread journal (#319 route B).
 *
 * Before this interface, the daemon carried 53 anonymous journal reads, most of them "the last line
 * matching this predicate". Each was a scan whose cost grew with the Thread's history. Naming the
 * questions lets one implementation be swapped for an index-backed one without touching call sites,
 * and lets one behaviour table (`tests/order-facts.test.ts`) pin every answer.
 *
 * Every method takes the journal file first, exactly like the Store primitives it replaces. A
 * `Store`-level implementation answers from the journal; a projection-backed one may answer from a
 * derived table, but must fall back to the journal on any doubt. Authorization never reads facts
 * from a projection — see the v3 design, §2.
 */
export interface OrderFacts {
  /** The newest line that creates this Order (`order.created`, or an `order.replaced` that creates it). */
  creation(file: string, orderId: string): ThreadEnvelope | undefined;
  /** The newest `order.replaced` naming this Order as its predecessor. */
  replacementOf(file: string, orderId: string): ThreadEnvelope | undefined;
  /** The last appended final answer for this Order, in append order (an operator override counts). */
  finalReply(file: string, orderId: string): ThreadEnvelope | undefined;
  /** Whether this Order has a report, plus the last final's `at`, read in one pass. */
  resultMarkers(file: string, orderId: string): OrderResultMarkers;
  /** The last durable close of exactly this Order (including a replacement of it). */
  close(file: string, orderId: string): ThreadEnvelope | undefined;
  /** The last `order.delivered` for (Order, agent, host), optionally protected-identity only. */
  delivery(file: string, orderId: string, agentId: string, host: string, protectedIdentity?: boolean): ThreadEnvelope | undefined;
  /**
   * The last delivery matching **every** supplied field — the inbound-evidence check, which is
   * stricter than "was delivered": it also pins the Thread, the emitting host, the authenticated
   * source Host and the exact assignment. A projection for this query needs those columns; until it
   * has them it must answer from the journal.
   */
  deliveryEvidence(file: string, filter: DeliveryEvidenceFilter): ThreadEnvelope | undefined;
  /**
   * The newest clarified answer creation in this Thread. `host` narrows it only where the caller's
   * original predicate did (recovery narrows to this Host; the reply guard does not).
   */
  clarificationAnswer(file: string, host?: string): ThreadEnvelope | undefined;
  /**
   * An identical `order.reported` already in the journal, judged by text and, when given, agent and
   * source. The operator report path matches on text+source only (its predicate never looked at the
   * author), so `agentId` is optional rather than defaulted.
   */
  reportExists(file: string, orderId: string, text: string, opts?: { agentId?: string; source?: "operator" }): ThreadEnvelope | undefined;
  /** The last human-clarification question Order (`order.created` with `needsHuman`). */
  clarificationQuestion(file: string, orderId: string): ThreadEnvelope | undefined;
  /** The last `order.overridden` that marks `final` for this agent. */
  overridden(file: string, orderId: string, agentId: string): ThreadEnvelope | undefined;
  /** The parent-side close recorded for a child Thread (`subthread.closed.childThreadId`). */
  childClosed(file: string, childThreadId: string): ThreadEnvelope | undefined;
}

/** Every field is optional except the Order; a supplied field must match exactly. */
export interface DeliveryEvidenceFilter {
  orderId: string;
  threadId?: string;
  host?: string;
  eventHostId?: string;
  agentId?: string;
  assignmentId?: string;
  /** Require the delivery to carry a nonempty assignmentId (legacy deliveries may omit it). */
  requireAssignmentId?: boolean;
  protectedIdentity?: boolean;
}

const creates = (orderId: string) => (env: ThreadEnvelope): boolean =>
  (env.event.type === "order.created" && env.event.order.orderId === orderId) ||
  (env.event.type === "order.replaced" && env.event.order.orderId === orderId);

/**
 * Whether this envelope is a final answer a reader can show. `orderReplyView` already folds the
 * operator override into a final reply; a reply that is `auditOnly` or still `awaitingOwner` is not
 * one (the same rule the result projection uses), so the explicit `final` flag alone is not enough.
 */
const isFinalReply = (env: ThreadEnvelope): boolean => {
  const reply = orderReplyView(env.event);
  return reply?.final === true && reply.type === "order.replied";
};

/**
 * The reference implementation: each answer is the original backward scan, predicate unchanged.
 * This is the control arm — a projection implementation must return the same value for the same
 * journal bytes.
 */
export class ScanOrderFacts implements OrderFacts {
  // Node's type stripping rejects parameter properties; the field is declared and assigned in full.
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  creation(file: string, orderId: string): ThreadEnvelope | undefined {
    return this.store.findLastEvent(file, (env) => env.orderId === orderId && creates(orderId)(env));
  }

  replacementOf(file: string, orderId: string): ThreadEnvelope | undefined {
    return this.store.findLastEvent(file, (env) => env.event.type === "order.replaced" && env.event.previousOrderId === orderId);
  }

  finalReply(file: string, orderId: string): ThreadEnvelope | undefined {
    return this.store.findLastEvent(file, (env) => env.orderId === orderId && isFinalReply(env));
  }

  resultMarkers(file: string, orderId: string): OrderResultMarkers {
    return this.store.readOrderResultMarkers(file, orderId);
  }

  close(file: string, orderId: string): ThreadEnvelope | undefined {
    return this.store.readOrderClose(file, orderId);
  }

  delivery(file: string, orderId: string, agentId: string, host: string, protectedIdentity = false): ThreadEnvelope | undefined {
    return this.store.findLastEvent(file, (env) => env.orderId === orderId && env.host === host &&
      env.event.type === "order.delivered" && env.event.agentId === agentId &&
      (!protectedIdentity || env.event.protectedIdentity === true));
  }

  deliveryEvidence(file: string, filter: DeliveryEvidenceFilter): ThreadEnvelope | undefined {
    return this.store.findLastEvent(file, (env) => env.orderId === filter.orderId && env.event.type === "order.delivered" &&
      (filter.threadId === undefined || env.threadId === filter.threadId) &&
      (filter.host === undefined || env.host === filter.host) &&
      (filter.eventHostId === undefined || env.eventHostId === filter.eventHostId) &&
      (filter.agentId === undefined || env.event.agentId === filter.agentId) &&
      (filter.assignmentId === undefined || env.event.assignmentId === filter.assignmentId) &&
      (!filter.requireAssignmentId || !!env.event.assignmentId) &&
      (!filter.protectedIdentity || env.event.protectedIdentity === true));
  }

  clarificationAnswer(file: string, host?: string): ThreadEnvelope | undefined {
    return this.store.findLastEvent(file, (env) => env.event.type === "order.created" &&
      !!env.event.order.clarificationRecipient && (host === undefined || env.event.order.from.host === host));
  }

  reportExists(file: string, orderId: string, text: string, opts: { agentId?: string; source?: "operator" } = {}): ThreadEnvelope | undefined {
    return this.store.findLastEvent(file, (env) => env.orderId === orderId && env.event.type === "order.reported" &&
      env.event.text === text &&
      (opts.agentId === undefined || env.event.agentId === opts.agentId) &&
      (opts.source === undefined || env.event.source === opts.source));
  }

  clarificationQuestion(file: string, orderId: string): ThreadEnvelope | undefined {
    return this.store.findLastEvent(file, (env) => env.orderId === orderId && env.event.type === "order.created" &&
      env.event.order.needsHuman === true);
  }

  overridden(file: string, orderId: string, agentId: string): ThreadEnvelope | undefined {
    return this.store.findLastEvent(file, (env) => env.orderId === orderId && env.event.type === "order.overridden" &&
      env.event.final && env.event.targetAgentId === agentId);
  }

  childClosed(file: string, childThreadId: string): ThreadEnvelope | undefined {
    return this.store.findLastEvent(file, (env) => env.event.type === "subthread.closed" && env.event.childThreadId === childThreadId);
  }
}