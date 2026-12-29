import { type ThreadEnvelope } from "@cafe/protocol";
import type { Store, OrderResultMarkers } from "./store.ts";
import { textHash } from "./event-columns.ts";

type Question = ThreadEnvelope & { event: Extract<ThreadEnvelope["event"], { type: "order.created" }> };

/** An absolute deadline ends execution; grace, idle time and missed leases do not revoke a run. */
export function fixedDeadlineTarget(event: ThreadEnvelope["event"]): string | undefined {
  if (event.type !== "order.failed" && !(event.type === "order.declined" && event.skipped)) return;
  return event.reason === "deadline_hard" || event.reason === "deadline" ? event.agentId : undefined;
}

/** Match a complete publication, ignoring other events in a legacy history response. */
export function clarificationPublication(events: readonly ThreadEnvelope[], ref: { threadId: string; parentThreadId: string; orderId?: string }): [Question, ThreadEnvelope] | undefined {
  const questions = events.filter((env): env is Question => {
    if (env.threadId !== ref.threadId || env.event.type !== "order.created") return false;
    const order = env.event.order;
    return !!env.eventId && !!order.needsHuman && !!order.parentOrderId && order.parentThreadId === ref.parentThreadId &&
      order.threadId === env.threadId && order.orderId === env.orderId && env.host === order.from.host &&
      (ref.orderId === undefined || env.orderId === ref.orderId);
  });
  const question = questions[0];
  if (!question || questions.length !== 1 || events.some((env) => env !== question && env.threadId === question.threadId &&
      env.orderId === question.orderId && (env.event.type === "order.created" || env.event.type === "order.replaced"))) return;
  const closes = events.filter((env) => env.threadId === question.threadId && env.orderId === question.orderId && env.event.type === "order.closed");
  const close = closes[0];
  if (closes.length !== 1 || !close || close.event.type !== "order.closed" || close.event.status !== "done" ||
      !close.eventId || close.eventId === question.eventId || close.host !== question.host || close.eventHostId !== question.eventHostId) return;
  return [question, close];
}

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
  /** A route recorded separately from creation, for the same Order. */
  route(file: string, orderId: string): ThreadEnvelope | undefined;
  /** The newest `order.replaced` naming this Order as its predecessor. */
  replacementOf(file: string, orderId: string): ThreadEnvelope | undefined;
  /** The last appended final answer for this Order, in append order (an operator override counts). */
  finalReply(file: string, orderId: string): ThreadEnvelope | undefined;
  /**
   * The final answer with the greatest event time, ties broken by append order (#319 v8 A6).
   *
   * This is the reader's view, not the journal's: a delayed backfill can append an event whose `at`
   * is older than a final already present, and a list or digest must still show the later-timed
   * answer. `finalReply` deliberately answers the other question ("what was appended last"), so the
   * two are separate facts rather than one that quietly changed meaning.
   */
  latestFinalReplyByTime(file: string, orderId: string): ThreadEnvelope | undefined;
  /** Whether this Order has a report, plus the last final's `at`, read in one pass. */
  resultMarkers(file: string, orderId: string): OrderResultMarkers;
  /** The last durable close of exactly this Order (including a replacement of it). */
  close(file: string, orderId: string): ThreadEnvelope | undefined;
  /** Last owner failure/skip for a target, to reconcile an execution after reconnection. */
  ownerTargetEnd(file: string, orderId: string, agentId: string, owner: Pick<ThreadEnvelope, "host" | "eventHostId">): ThreadEnvelope | undefined;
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
  /** The first committed report of an exact Order, irrespective of its author. */
  firstReport(file: string, orderId: string): ThreadEnvelope | undefined;
  /** The latest committed report of an exact Order. */
  lastReport(file: string, orderId: string): ThreadEnvelope | undefined;
  /** The last human-clarification question Order (`order.created` with `needsHuman`). */
  clarificationQuestion(file: string, orderId: string): ThreadEnvelope | undefined;
  /** The last `order.overridden` that marks `final` for this agent. */
  overridden(file: string, orderId: string, agentId: string): ThreadEnvelope | undefined;
  /** The owner's acceptance of this agent's final for the Order (`order.final-accepted`), if any. */
  accepted(file: string, orderId: string, agentId: string): ThreadEnvelope | undefined;
  /** The parent-side close recorded for one Order of a child Thread (`subthread.closed`). */
  childClosed(file: string, childThreadId: string, childOrderId: string): ThreadEnvelope | undefined;
  /** The latest appended child closure for this exact parent Order. */
  latestChildClose(file: string, orderId: string, throughAt: number): ThreadEnvelope | undefined;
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

/**
 * The one implementation. Every method is a single indexed query: "the newest row of this type
 * matching these columns", plus a re-read of that row's json when the caller needs an envelope.
 *
 * `orderReplyView` still decides "is this a final answer a reader can show", because that rule is a
 * property of the event, not of the query: an `auditOnly` or `awaitingOwner` reply is present in the
 * table but is not an answer.
 */
export class SqlOrderFacts implements OrderFacts {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  private newest(file: string, sql: string, ...args: Array<string | number>): ThreadEnvelope | undefined {
    return this.store.readNewestEvent(file, sql, ...args);
  }

  // Round 96 (review I3): `ORDER BY +seq` where the bare column made the planner prefer walking the
  // Thread's (thread_id, seq) index backwards over seeking the Order (or previous-Order) index and
  // sorting its few rows. Without ANALYZE the planner cannot tell those ranges apart; this can.
  creation(file: string, orderId: string): ThreadEnvelope | undefined {
    return this.newest(file,
      "SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND type IN ('order.created','order.replaced') AND (json_extract(json, '$.event.order.orderId') = ?) ORDER BY +seq DESC LIMIT 1",
      orderId, orderId);
  }

  route(file: string, orderId: string): ThreadEnvelope | undefined {
    return this.newest(file, "SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND type = 'order.routed' ORDER BY +seq DESC LIMIT 1", orderId);
  }

  replacementOf(file: string, orderId: string): ThreadEnvelope | undefined {
    return this.newest(file,
      "SELECT json FROM events WHERE thread_id = ? AND type = 'order.replaced' AND previous_order_id = ? ORDER BY +seq DESC LIMIT 1", orderId);
  }

  finalReply(file: string, orderId: string): ThreadEnvelope | undefined {
    // `final_answer` is the indexed form of `orderReplyView(...)?.final === true`, so this is one row
    // rather than a bounded walk that could drop an old final behind many newer non-final replies.
    // `+seq` keeps the planner on events_final_answer instead of the Thread's (thread_id, seq) walk.
    return this.newest(file,
      "SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND final_answer = 1 ORDER BY +seq DESC LIMIT 1", orderId);
  }

  latestFinalReplyByTime(file: string, orderId: string): ThreadEnvelope | undefined {
    return this.newest(file,
      "SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND final_answer = 1 ORDER BY at DESC, seq DESC LIMIT 1", orderId);
  }

  resultMarkers(file: string, orderId: string): OrderResultMarkers {
    return this.store.readOrderResultMarkers(file, orderId);
  }

  close(file: string, orderId: string): ThreadEnvelope | undefined {
    return this.store.readOrderClose(file, orderId);
  }

  ownerTargetEnd(file: string, orderId: string, agentId: string, owner: Pick<ThreadEnvelope, "host" | "eventHostId">): ThreadEnvelope | undefined {
    return this.newest(file,
      "SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND type IN ('order.failed','order.declined') AND agent_id = ? AND host = ? AND coalesce(event_host_id, '') = ? ORDER BY +seq DESC LIMIT 1",
      orderId, agentId, owner.host, owner.eventHostId ?? "");
  }

  delivery(file: string, orderId: string, agentId: string, host: string, protectedIdentity = false): ThreadEnvelope | undefined {
    return this.newest(file,
      `SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND type = 'order.delivered' AND agent_id = ? AND host = ?${protectedIdentity ? " AND protected = 1" : ""} ORDER BY seq DESC LIMIT 1`,
      orderId, agentId, host);
  }

  deliveryEvidence(file: string, filter: DeliveryEvidenceFilter): ThreadEnvelope | undefined {
    const where = ["order_id = ?", "type = 'order.delivered'"];
    const args: Array<string | number> = [filter.orderId];
    const add = (column: string, value: string | boolean | undefined) => {
      if (value === undefined) return;
      where.push(`${column} = ?`);
      args.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
    };
    add("thread_id", filter.threadId);
    add("host", filter.host);
    add("event_host_id", filter.eventHostId);
    add("agent_id", filter.agentId);
    add("assignment_id", filter.assignmentId);
    if (filter.requireAssignmentId) where.push("assignment_id IS NOT NULL");
    add("protected", filter.protectedIdentity);
    return this.newest(file, `SELECT json FROM events WHERE thread_id = ? AND ${where.join(" AND ")} ORDER BY +seq DESC LIMIT 1`, ...args);
  }

  clarificationAnswer(file: string, host?: string): ThreadEnvelope | undefined {
    return this.newest(file,
      `SELECT json FROM events WHERE thread_id = ? AND type = 'order.created' AND clarification_recipient = 1${host !== undefined ? " AND from_host = ?" : ""} ORDER BY seq DESC LIMIT 1`,
      ...(host !== undefined ? [host] : []));
  }

  reportExists(file: string, orderId: string, text: string, opts: { agentId?: string; source?: "operator" } = {}): ThreadEnvelope | undefined {
    const where = ["order_id = ?", "type = 'order.reported'", "text_hash = ?"];
    const args: Array<string | number> = [orderId, textHash(text)];
    if (opts.agentId !== undefined) { where.push("agent_id = ?"); args.push(opts.agentId); }
    if (opts.source !== undefined) { where.push("source = ?"); args.push(opts.source); }
    return this.newest(file, `SELECT json FROM events WHERE thread_id = ? AND ${where.join(" AND ")} ORDER BY +seq DESC LIMIT 1`, ...args);
  }

  firstReport(file: string, orderId: string): ThreadEnvelope | undefined {
    return this.newest(file, "SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND type = 'order.reported' ORDER BY +seq LIMIT 1", orderId);
  }

  lastReport(file: string, orderId: string): ThreadEnvelope | undefined {
    return this.newest(file, "SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND type = 'order.reported' ORDER BY +seq DESC LIMIT 1", orderId);
  }

  clarificationQuestion(file: string, orderId: string): ThreadEnvelope | undefined {
    return this.newest(file,
      "SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND type = 'order.created' AND needs_human = 1 ORDER BY seq DESC LIMIT 1", orderId);
  }

  overridden(file: string, orderId: string, agentId: string): ThreadEnvelope | undefined {
    return this.newest(file,
      "SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND type = 'order.overridden' AND final = 1 AND target_agent_id = ? ORDER BY seq DESC LIMIT 1",
      orderId, agentId);
  }

  accepted(file: string, orderId: string, agentId: string): ThreadEnvelope | undefined {
    return this.newest(file,
      "SELECT json FROM events WHERE thread_id = ? AND order_id = ? AND type = 'order.final-accepted' AND agent_id = ? ORDER BY seq DESC LIMIT 1",
      orderId, agentId);
  }

  childClosed(file: string, childThreadId: string, childOrderId: string): ThreadEnvelope | undefined {
    return this.newest(file,
      "SELECT json FROM events WHERE thread_id = ? AND type = 'subthread.closed' AND child_thread_id = ? AND json_extract(json, '$.event.childOrderId') = ? ORDER BY seq DESC LIMIT 1", childThreadId, childOrderId);
  }

  latestChildClose(file: string, orderId: string, throughAt: number): ThreadEnvelope | undefined {
    return this.newest(file,
      "SELECT json FROM events INDEXED BY events_order_type_seq WHERE thread_id = ? AND order_id = ? AND type = 'subthread.closed' AND at <= ? ORDER BY seq DESC LIMIT 1", orderId, throughAt);
  }
}
