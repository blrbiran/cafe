import { canonicalJson, eventAssignments, eventRoute, ThreadEnvelope, type LogEntry } from "@cafe/protocol";
import { sameCreation } from "./domain/assignment-evidence.ts";

export interface ClosedHistoryStatus {
  count: number;
  recent: Array<{ threadId: string; orderId: string; closeEventId: string; reason: string }>;
}

export interface ClosedOrderFacts {
  creation: ThreadEnvelope;
  close: ThreadEnvelope;
  cancel?: ThreadEnvelope;
}

export function closedOrderFacts(rows: readonly { json: string; originHost: string }[], threadId: string, orderId: string): ClosedOrderFacts | undefined {
  let creation: ThreadEnvelope | undefined;
  let close: ThreadEnvelope | undefined;
  let cancel: ThreadEnvelope | undefined;
  for (const row of rows) {
    let env: ThreadEnvelope;
    try { env = JSON.parse(row.json); } catch { return; }
    if (env?.threadId !== threadId || env.orderId !== orderId || !ThreadEnvelope.safeParse(env).success || env.eventHostId) return;
    env.originHost = row.originHost;
    const event = env.event;
    if (event.type === "order.created" && validCreation(env) && !creation) creation = env;
    else if (event.type === "order.closed" && terminal(env) && !close) close = env;
    else if (event.type === "order.cancelled" && !cancel) cancel = env;
    else return;
  }
  if (creation && close) return { creation, close, cancel };
}

function validCreation(env: ThreadEnvelope): boolean {
  const event = env.event;
  return event.type === "order.created" && !eventRoute(event) && !eventAssignments(event).length &&
    event.order.threadId === env.threadId && event.order.orderId === env.orderId && event.order.from.host === env.host &&
    !event.order.clarificationRecipient;
}

function terminal(env: ThreadEnvelope): boolean {
  return env.event.type === "order.closed" && ["done", "failed", "cancelled"].includes(env.event.status);
}

function sameLegacyRow(a: ThreadEnvelope, b: ThreadEnvelope): boolean {
  // Independent JSONL imports numbered the same history differently on each Host.
  const { originSeq: _aPosition, ...aRow } = a;
  const { originSeq: _bPosition, ...bRow } = b;
  return canonicalJson(aRow) === canonicalJson(bRow);
}

export function isLegacyPublicRoute(env: ThreadEnvelope): boolean {
  return env.event?.type === "order.routed" && !env.eventHostId && ThreadEnvelope.safeParse(env).success &&
    !eventRoute(env.event)?.decision.variants && !eventAssignments(env.event).length;
}

/** Group a bounded reply once. A replacement is relevant to both of its Orders. */
export function indexClosedHistory(entries: readonly LogEntry[]): Map<string, LogEntry[]> {
  const byOrder = new Map<string, LogEntry[]>();
  const add = (id: string, row: LogEntry) => {
    const rows = byOrder.get(id);
    if (rows) rows.push(row);
    else byOrder.set(id, [row]);
  };
  for (const row of entries) {
    const { env } = row;
    if (typeof env.orderId !== "string") continue;
    add(env.orderId, row);
    if (env.event?.type === "order.replaced" && typeof env.event.previousOrderId === "string" && env.event.previousOrderId !== env.orderId) {
      add(env.event.previousOrderId, row);
    }
  }
  return byOrder;
}

/** Check only the selected Order's evidence. */
export function historicalRoute(rows: readonly LogEntry[], facts: ClosedOrderFacts): { route?: ThreadEnvelope; refused?: ThreadEnvelope; problem?: string } {
  const { threadId, orderId, host } = facts.creation;
  const routes = rows.filter(({ env }) => env.event?.type === "order.routed");
  const fail = (problem: string) => ({ problem });
  if (rows.some(({ env }) => env.event?.type === "order.replaced")) return fail("replacement cannot prove the closed Order's route");
  if (routes.length > 1) return fail("Root holds several routes for the Order");
  const created = rows.filter(({ env }) => env.event?.type === "order.created");
  const closed = rows.filter(({ env }) => env.event?.type === "order.closed");
  const cancelled = rows.filter(({ env }) => env.event?.type === "order.cancelled");
  const owner = (row: LogEntry) => row.env.threadId === threadId && row.env.orderId === orderId && row.env.host === host && !row.env.eventHostId &&
    row.originHost === (facts.creation.originHost ?? host) && (row.env.originHost === undefined || row.env.originHost === row.originHost) &&
    ThreadEnvelope.safeParse(row.env).success;
  const envelope = (row: LogEntry): ThreadEnvelope => ({ ...row.env, originHost: row.originHost, originSeq: row.originSeq ?? undefined });
  if (created.length !== 1 || !owner(created[0]!) || !validCreation(created[0]!.env) || !sameCreation(facts.creation, created[0]!.env)) {
    return fail("Root creation does not match the local Order");
  }
  if (closed.length !== 1 || !owner(closed[0]!) || !sameLegacyRow(facts.close, envelope(closed[0]!))) {
    return fail("Root close does not match the local close");
  }
  if (cancelled.length !== (facts.cancel ? 1 : 0) || (facts.cancel && (!owner(cancelled[0]!) ||
      !sameLegacyRow(facts.cancel, envelope(cancelled[0]!)) || facts.close.event.type !== "order.closed" || facts.close.event.status !== "cancelled"))) {
    return fail("Root cancellation does not match the local cancellation");
  }
  if (!routes.length) return {};
  const routed = routes[0]!;
  if (!owner(routed) || !isLegacyPublicRoute(routed.env)) {
    return fail("Root route is not a public legacy route from the Order owner");
  }
  const end = cancelled[0]?.pos ?? closed[0]!.pos;
  if (created[0]!.pos >= routed.pos || routed.pos >= end || (cancelled[0] && cancelled[0].pos >= closed[0]!.pos)) {
    return { refused: envelope(routed), problem: "Root route is outside the Order's pre-close history" };
  }
  return { route: envelope(routed) };
}
