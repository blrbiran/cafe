import { describe, expect, it } from "vitest";
import type { Order, ThreadEnvelope, ThreadEventBody } from "@cafe/protocol";
import {
  initialOrderState,
  reduceOrder,
  type OrderContext,
  type OrderState,
  type OrderTiming,
} from "../packages/daemon/src/domain/order-core.ts";
import { envelope, order as baseOrder } from "./fixtures/envelopes.ts";

/** E3 (#293): a bound terminal wait must not keep the idle window fresh; the deadline bounds it. */
const at = 1_700_000_000_000;
const timing: OrderTiming = {
  ackTimeoutMs: 30_000,
  heartbeatIntervalMs: 5_000,
  heartbeatMisses: 3,
  unicastDeadlineMs: 60_000,
  deadlineIdleMs: 10_000,
  broadcastDeadlineMs: 120_000,
  deadlineHardMs: 6 * 60 * 60_000,
  graceMs: 2_000,
};

const order = (extra: Partial<Order> = {}): Order => baseOrder({ body: "q", createdAt: at, ...extra });
let seq = 0;
const env = (event: ThreadEventBody): ThreadEnvelope => envelope(event, { eventId: `w${++seq}`, at: at + seq });

function context(waiting: boolean, overrides: Partial<OrderContext> = {}): OrderContext {
  return {
    now: at,
    ownOrder: true,
    assignmentIdOf: () => undefined,
    timing,
    isWaitingForInput: () => waiting,
    ...overrides,
  };
}

function open(): OrderState {
  return initialOrderState(order(), {
    decision: { targets: ["a"], mode: "unicast", reason: "route", router: "rules", candidates: [] },
    targets: ["a"],
  });
}

describe("waiting deadline (E3)", () => {
  it("keeps the idle window still when a heartbeat comes from a bound dialog", () => {
    const acked = reduceOrder(open(), { kind: "event", env: env({ type: "order.acked", agentId: "a" }) }, context(false));
    const first = acked.state.deadlineAt;
    // A normal heartbeat moves the deadline; a waiting one leaves it where it was.
    const moving = reduceOrder(acked.state, { kind: "event", env: env({ type: "order.heartbeat", agentId: "a" }) }, context(false));
    const still = reduceOrder(acked.state, { kind: "event", env: env({ type: "order.heartbeat", agentId: "a" }) }, context(true));
    expect(moving.state.deadlineAt).toBeGreaterThan(first!);
    expect(still.state.deadlineAt).toBe(first);
    // The lease is still renewed, so the target is not failed as "lost".
    expect(still.effects).toContainEqual({ kind: "arm-heartbeat", agentId: "a" });
  });

  it("fails a waiting target at the idle deadline with the terminal reason", () => {
    let state = initialOrderState(order(), {
      decision: { targets: ["a"], mode: "unicast", reason: "route", router: "rules", candidates: [] },
      targets: ["a"],
    });
    state = reduceOrder(state, { kind: "event", env: env({ type: "order.acked", agentId: "a" }) }, context(true)).state;
    const { state: after, effects } = reduceOrder(state, { kind: "timer", timer: "deadline" }, context(true));
    expect(effects).toContainEqual({ kind: "emit", event: { type: "order.failed", agentId: "a", reason: "waiting for input in its terminal", unavailable: true } });
    // The deadline keeps its existing terminal settlement: with no target left the Order fails.
    expect(after.targets.get("a")).toBe("failed");
    expect(after.status).toBe("failed");
  });

  it("preserves the caller's explicit deadline reason even when a target is waiting", () => {
    const state = initialOrderState(order({ deadlineMs: 100 }), {
      decision: { targets: ["a"], mode: "unicast", reason: "route", router: "rules", candidates: [] },
      targets: ["a"],
    });
    const { effects } = reduceOrder(state, { kind: "timer", timer: "deadline" }, context(true, { now: at + 100 }));
    expect(effects).toContainEqual({ kind: "emit", event: { type: "order.failed", agentId: "a", reason: "deadline", unavailable: true } });
  });

  it("does not relabel a target that is not waiting", () => {
    const state = reduceOrder(open(), { kind: "event", env: env({ type: "order.acked", agentId: "a" }) }, context(false)).state;
    const { effects } = reduceOrder(state, { kind: "timer", timer: "deadline" }, context(false));
    expect(effects).toContainEqual({ kind: "emit", event: { type: "order.failed", agentId: "a", reason: "deadline_idle", unavailable: true } });
  });

  it("a replay without dialog evidence folds the same deadline reason", () => {
    const state = reduceOrder(open(), { kind: "event", env: env({ type: "order.acked", agentId: "a" }) }, context(false)).state;
    const replay: OrderContext = { now: at, ownOrder: true, assignmentIdOf: () => undefined, timing };
    const { effects } = reduceOrder(state, { kind: "timer", timer: "deadline" }, replay);
    expect(effects).toContainEqual({ kind: "emit", event: { type: "order.failed", agentId: "a", reason: "deadline_idle", unavailable: true } });
  });
});
