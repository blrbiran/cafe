/**
 * Shared builders for Orders, Thread envelopes and Thread metas in tests.
 *
 * Every builder takes overrides that are spread last, so a test states only the fields it cares
 * about. Defaults are fixed values (no counters, no clocks): a test that needs advancing ids or
 * timestamps wraps `envelope` in a local closure that supplies them.
 */
import type { Order, ThreadEnvelope, ThreadEventBody, ThreadMeta } from "@cafe/protocol";

/** A fixed wall-clock instant (2025-01-01T00:00:00Z) used as the default `at` / `createdAt`. */
export const FIXTURE_AT = 1_735_689_600_000;
export const FIXTURE_HOST = "h1";
export const FIXTURE_FROM = { id: "cli:owner", address: "cli@h1", host: FIXTURE_HOST };

/**
 * An event body as a test writes it: a schema-valid `ThreadEventBody`, or a loose shape for tests
 * that feed partial or legacy events straight to readers (the builders do not validate).
 */
export type EventInput = ThreadEventBody | ({ type: string } & Record<string, unknown>);

/** An Order with every defaulted field filled in, as `Order.parse` would leave it. */
export function order(overrides: Partial<Order> | Record<string, unknown> = {}): Order {
  return {
    orderId: "o1", threadId: "t1", kind: "order", from: FIXTURE_FROM, body: "body",
    createdAt: FIXTURE_AT, turn: 1, chain: [], depth: 0, history: [], ...overrides,
  } as Order;
}

/** One envelope around `event`; overrides replace or add envelope fields (eventId, at, host, originSeq, ...). */
export function envelope(event: EventInput, overrides: Partial<ThreadEnvelope> = {}): ThreadEnvelope {
  return { eventId: "e1", threadId: "t1", orderId: "o1", host: FIXTURE_HOST, at: FIXTURE_AT, event, ...overrides } as ThreadEnvelope;
}

/** A Thread meta for one finished single-turn Order. */
export function threadMeta(overrides: Partial<ThreadMeta> = {}): ThreadMeta {
  return {
    threadId: "t1", orderId: "o1", kind: "order", from: FIXTURE_FROM, targets: [], status: "done",
    summary: "q", summaryTurn: 1, createdAt: FIXTURE_AT, file: "/x/t1.jsonl", turns: 1, replies: [], declines: [], ...overrides,
  };
}

// Common event bodies. Optional fields go in `extra`, spread last.

export const created = (o: Order | Record<string, unknown> = order(), extra: Record<string, unknown> = {}) =>
  ({ type: "order.created", order: o, ...extra }) as ThreadEventBody;

export const replied = (text: string, extra: { agentId?: string; final?: boolean } & Record<string, unknown> = {}) =>
  ({ type: "order.replied", agentId: "a", text, final: true, ...extra }) as ThreadEventBody;

export const heartbeat = (agentId = "a", extra: Record<string, unknown> = {}) =>
  ({ type: "order.heartbeat", agentId, ...extra }) as ThreadEventBody;

export const closed = (status: "done" | "failed" | "cancelled" | (string & {}) = "done", extra: Record<string, unknown> = {}) =>
  ({ type: "order.closed", status, ...extra }) as ThreadEventBody;
