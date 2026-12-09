import {
  armFromState as reduceArmFromState,
  reduceOrder,
  type OrderContext,
  type OrderEffect,
  type OrderInput,
  type OrderState,
  type OrderTiming,
} from "../domain/order-core.ts";

/**
 * Round 89 (#319 v6 P1.5): the Order shell — the part that turns a pure reducer into running timers.
 *
 * `domain/order-core.ts` decides; this class owns the consequences that need a clock:
 *
 *   - `timers` (one lease per target), `deadline` and `grace` are armed here and cleared here;
 *   - `input` is the single entry point: reduce, run the effects, then reconcile the timers;
 *   - `armFromState` rebuilds only what a folded state still asks for — never grace, because grace
 *     is a live transition the journal cannot hold.
 *
 * The daemon still decides *what* the effects mean (dispatch, emit, probe, close). It hands those
 * in as `OrderShellDeps`; the shell holds no Store, Peer or registry reference of its own.
 */

/** What the shell owns per Order. The daemon's `Tracking` extends this with peers and assignments. */
export interface ShellTracking {
  order: { orderId: string; threadId: string };
  /** The assignment of the latest Order creation, which tells a replacement from a first turn. */
  creation: { event: { type: string } };
  state: OrderState;
  timers: Map<string, ReturnType<typeof setTimeout>>;
  /** The deadline timer currently armed for `state.deadlineAt` (re-armed only when it moves). */
  deadline?: ReturnType<typeof setTimeout>;
  /** The grace timer currently armed for `state.graceAt`; never re-armed on replay. */
  grace?: ReturnType<typeof setTimeout>;
  /** The deadline/grace values those timers were armed for, so a reconcile only re-arms on change. */
  armedDeadlineAt?: number;
  armedGraceAt?: number;
  /** The reducer already produced the one close; a repeated effect must not append a second. */
  closeMinted?: boolean;
}

export interface OrderShellDeps<T extends ShellTracking> {
  timing: OrderTiming;
  /** The current durable assignment ID for one target of the Order being reduced. */
  assignmentIdOf(agentId: string): string | undefined;
  emit(t: T, event: import("@cafe/protocol").ThreadEventBody): void;
  dispatch(t: T, agentId: string): void;
  /** #276: probe a target that never acknowledged (the daemon checks whether it is busy). */
  probe(t: T, agentId: string): void;
  retryAck(t: T, agentId: string): void;
  close(t: T, status: "done" | "failed" | "cancelled"): void;
  /** A replacement's first delivery: wait for the target to be reachable, then dispatch or ack. */
  resumeReplacementDispatch(t: T, agentId: string): void;
  /** A replacement target needs a fresh dispatch before its ack lease is armed. */
  needsDispatch(t: T, agentId: string): boolean;
  /**
   * #319: extra ack-lease time for one target, e.g. the attachment download its Host must finish
   * before the Barista sees the Order. Absent means none.
   */
  ackAllowanceMs?(t: T, agentId: string): number;
  /** Set (or clear) the Order the next `assignmentIdOf` call is about. */
  active(t: T | undefined): void;
}

export class OrderShell<T extends ShellTracking> {
  private readonly deps: OrderShellDeps<T>;

  constructor(deps: OrderShellDeps<T>) {
    this.deps = deps;
  }

  /** The one live entry point. The reducer owns every transition; the shell executes the effects. */
  input(t: T, input: OrderInput): void {
    this.deps.active(t);
    let reduced: ReturnType<typeof reduceOrder>;
    try {
      reduced = reduceOrder(t.state, input, this.context());
    } finally {
      this.deps.active(undefined);
    }
    const { state, effects } = reduced;
    t.state = state;
    this.runEffects(t, effects);
    this.syncTimers(t);
  }

  context(now = Date.now()): OrderContext {
    return {
      now,
      ownOrder: true,
      assignmentIdOf: (agentId) => this.deps.assignmentIdOf(agentId),
      timing: this.deps.timing,
    };
  }

  runEffects(t: T, effects: readonly OrderEffect[]): void {
    for (const effect of effects) {
      switch (effect.kind) {
        case "emit":
          this.deps.emit(t, effect.event);
          break;
        case "dispatch":
          this.deps.dispatch(t, effect.agentId);
          break;
        case "probe":
          this.deps.probe(t, effect.agentId);
          break;
        case "arm-ack":
          this.armAck(t, effect.agentId);
          break;
        case "arm-heartbeat":
          this.armHeartbeat(t, effect.agentId);
          break;
        case "retry-ack":
          this.deps.retryAck(t, effect.agentId);
          break;
        case "clear":
          if (effect.agentId) this.clearTimer(t, effect.agentId);
          else this.clearAll(t);
          break;
        case "close":
          this.deps.close(t, effect.status);
          break;
      }
    }
  }

  /** Re-arm the deadline/grace timers only when the reducer moved their moment. */
  syncTimers(t: T): void {
    if (t.armedDeadlineAt !== t.state.deadlineAt) this.armDeadline(t);
    if (t.armedGraceAt !== t.state.graceAt) {
      if (t.grace) clearTimeout(t.grace);
      t.grace = undefined;
      t.armedGraceAt = t.state.graceAt;
      // Never re-armed on replay: only a live transition sets `graceAt` and calls this.
      if (t.state.graceAt !== undefined && t.state.status === "open") {
        t.grace = setTimeout(() => this.input(t, { kind: "timer", timer: "grace" }), Math.max(0, t.state.graceAt - Date.now()));
        t.grace.unref?.();
      }
    }
  }

  armDeadline(t: T): void {
    if (t.deadline) clearTimeout(t.deadline);
    t.deadline = undefined;
    t.armedDeadlineAt = t.state.deadlineAt;
    if (t.state.status !== "open" || t.state.deadlineAt === undefined) return;
    t.deadline = setTimeout(() => this.input(t, { kind: "timer", timer: "deadline" }), Math.max(0, t.state.deadlineAt - Date.now()));
    t.deadline.unref?.();
  }

  armAck(t: T, agentId: string): void {
    this.clearTimer(t, agentId);
    const ms = this.deps.timing.ackTimeoutMs + (this.deps.ackAllowanceMs?.(t, agentId) ?? 0);
    t.timers.set(agentId, setTimeout(() => this.input(t, { kind: "timer", timer: "ack", agentId }), ms));
  }

  armHeartbeat(t: T, agentId: string): void {
    this.clearTimer(t, agentId);
    t.timers.set(
      agentId,
      setTimeout(() => this.input(t, { kind: "timer", timer: "heartbeat", agentId }), this.deps.timing.heartbeatIntervalMs * this.deps.timing.heartbeatMisses),
    );
  }

  clearTimer(t: T, agentId: string): void {
    const timer = t.timers.get(agentId);
    if (timer) clearTimeout(timer);
    t.timers.delete(agentId);
  }

  /** Every timer this Order holds: the per-target leases and the two single-shot ones. */
  clearAll(t: T): void {
    for (const timer of t.timers.values()) clearTimeout(timer);
    t.timers.clear();
    if (t.deadline) clearTimeout(t.deadline);
    t.deadline = undefined;
    t.armedDeadlineAt = undefined;
    if (t.grace) clearTimeout(t.grace);
    t.grace = undefined;
    t.armedGraceAt = undefined;
  }

  /**
   * Lease every target the final state says is still live. Grace is deliberately not re-armed:
   * it is a live transition, and a restart after the window must not close an Order by a timer
   * nobody set.
   */
  armFromState(t: T): void {
    const leases = reduceArmFromState(t.state);
    if (t.creation.event.type === "order.replaced") {
      for (const agentId of leases.ack) {
        if (this.deps.needsDispatch(t, agentId)) {
          this.deps.resumeReplacementDispatch(t, agentId);
          continue;
        }
        this.armAck(t, agentId);
      }
    } else {
      for (const agentId of leases.ack) this.armAck(t, agentId);
    }
    for (const agentId of leases.heartbeat) this.armHeartbeat(t, agentId);
    this.armDeadline(t);
  }
}

export type { OrderEffect, OrderInput, OrderState };
