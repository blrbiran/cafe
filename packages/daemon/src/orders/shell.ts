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
  /** The grace timer currently armed for `state.graceAt` (never re-armed on replay). */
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
  /**
   * Round 102 (#319): a recovered target that was never sent waits for its route; the daemon owns the
   * wait table (it knows the registry and the links) and dispatches when the route appears.
   */
  park(t: T, agentId: string): void;
  /**
   * #319: extra ack-lease time for one target, e.g. the attachment download its Host must finish
   * before the Barista sees the Order. Absent means none.
   */
  ackAllowanceMs?(t: T, agentId: string): number;
  /** Set (or clear) the Order the next `assignmentIdOf` call is about. */
  active(t: T | undefined): void;
  /** E3 (#293): the target is waiting at a dialog bound to this Order (live evidence only). */
  isWaitingForInput?(order: import("@cafe/protocol").Order, agentId: string): boolean;
  timerFailed?(orderId: string, error: unknown): void;
}

type ClockSample = { wall: number; mono: number };
const clockSample = (): ClockSample => ({ wall: Date.now(), mono: performance.now() });
const timeLeft = (end: ClockSample, now: ClockSample) => Math.min(end.wall - now.wall, end.mono - now.mono);

export class OrderShell<T extends ShellTracking> {
  private readonly deps: OrderShellDeps<T>;
  private sample = clockSample();
  private pause?: { from: ClockSample; to: ClockSample };
  private readonly sampler: ReturnType<typeof setInterval>;
  private readonly recoveryEnds = new WeakMap<ReturnType<typeof setTimeout>, ClockSample>();
  private readonly retries = new Map<T, { timer: ReturnType<typeof setTimeout>; effects: readonly OrderEffect[] }>();

  constructor(deps: OrderShellDeps<T>) {
    this.deps = deps;
    this.sampler = setInterval(() => this.observeClock(), Math.max(1, Math.floor(deps.timing.heartbeatIntervalMs / 2)));
    this.sampler.unref?.();
  }

  stop(): void {
    clearInterval(this.sampler);
    for (const { timer } of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
  }

  private retryEffects(t: T, effects: readonly OrderEffect[], error: unknown): void {
    this.deps.timerFailed?.(t.order.orderId, error);
    const timer = setTimeout(() => {
      this.retries.delete(t);
      this.runEffects(t, effects, true);
      this.syncTimers(t);
    }, 1_000);
    timer.unref?.();
    this.retries.set(t, { timer, effects });
  }

  private flushEffects(t: T): boolean {
    const retry = this.retries.get(t);
    if (!retry) return true;
    clearTimeout(retry.timer);
    this.retries.delete(t);
    this.runEffects(t, retry.effects, true);
    this.syncTimers(t);
    return !this.retries.has(t);
  }

  private observeClock(): ClockSample {
    const from = this.sample;
    const to = clockSample();
    const threshold = 2 * this.deps.timing.heartbeatIntervalMs;
    if (to.mono - from.mono >= threshold || to.wall - from.wall >= threshold) this.pause = { from, to };
    this.sample = to;
    return to;
  }

  /** The first due conversation boundary wins, independently of timer delivery order. */
  settleDue(t: T, now = Date.now(), agentId?: string): boolean {
    if (!this.flushEffects(t)) return false;
    if (t.state.status !== "open") return true;
    const deadline = t.state.deadlineAt ?? Infinity;
    const grace = t.state.graceAt ?? Infinity;
    if (deadline <= now && deadline <= grace) this.input(t, { kind: "timer", timer: "deadline" }, now);
    else if (grace <= now) this.input(t, { kind: "timer", timer: "grace" }, now);
    else if (agentId) {
      const timer = t.timers.get(agentId);
      const end = timer && this.recoveryEnds.get(timer);
      if (end && timeLeft(end, { wall: now, mono: performance.now() }) <= 0) {
        this.input(t, { kind: "timer", timer: "heartbeat", agentId, afterPause: true }, now);
      }
    }
    return !this.retries.has(t);
  }

  /** The one live entry point. The reducer owns every transition; the shell executes the effects. */
  input(t: T, input: OrderInput, now = Date.now()): void {
    this.deps.active(t);
    let reduced: ReturnType<typeof reduceOrder>;
    try {
      reduced = reduceOrder(t.state, input, { ...this.context(now), isWaitingForInput: this.deps.isWaitingForInput });
    } finally {
      this.deps.active(undefined);
    }
    const { state, effects } = reduced;
    t.state = state;
    this.runEffects(t, effects, input.kind === "timer");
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

  runEffects(t: T, effects: readonly OrderEffect[], retryWrite = false): void {
    for (const [index, effect] of effects.entries()) {
      switch (effect.kind) {
        case "emit":
          try {
            this.deps.emit(t, effect.event);
          } catch (error) {
            if (!retryWrite) throw error;
            // State has advanced. Resume at the failed write, not from the start of a batch
            // whose earlier target verdicts may already be in the journal.
            this.retryEffects(t, effects.slice(index), error);
            return;
          }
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
    const graceAt = t.state.graceAt;
    if (t.armedGraceAt !== graceAt) {
      if (t.grace) clearTimeout(t.grace);
      t.grace = undefined;
      t.armedGraceAt = graceAt;
      if (graceAt !== undefined && t.state.status === "open") {
        const timer = setTimeout(() => {
          if (t.grace !== timer) return;
          t.armedGraceAt = undefined;
          this.settleDue(t);
          this.syncTimers(t);
        }, Math.max(0, graceAt - Date.now()));
        t.grace = timer;
        timer.unref?.();
      }
    }
  }

  armDeadline(t: T): void {
    if (t.deadline) clearTimeout(t.deadline);
    t.deadline = undefined;
    t.armedDeadlineAt = t.state.deadlineAt;
    if (t.state.status !== "open" || t.state.deadlineAt === undefined) return;
    const timer = setTimeout(() => {
      if (t.deadline !== timer) return;
      t.armedDeadlineAt = undefined;
      this.settleDue(t);
      this.syncTimers(t);
    }, Math.max(0, t.state.deadlineAt - Date.now()));
    t.deadline = timer;
    timer.unref?.();
  }

  armAck(t: T, agentId: string): void {
    this.clearTimer(t, agentId);
    const ms = this.deps.timing.ackTimeoutMs + (this.deps.ackAllowanceMs?.(t, agentId) ?? 0);
    const timer = setTimeout(() => {
      if (!this.settleDue(t)) return;
      if (t.timers.get(agentId) === timer) this.input(t, { kind: "timer", timer: "ack", agentId });
    }, ms);
    t.timers.set(agentId, timer);
  }

  armHeartbeat(t: T, agentId: string): void {
    this.clearTimer(t, agentId);
    const armed = this.observeClock();
    const beat = this.deps.timing.heartbeatIntervalMs;
    const lease = beat * this.deps.timing.heartbeatMisses;
    // Whichever clock advances through suspension can witness a nominal lease deadline.
    const crossed = (from: number, to: number, at: number) => at + lease > from && at + lease <= to;
    const schedule = (ms: number, recoveryEnd?: ClockSample) => {
      const timer = setTimeout(() => {
        if (t.timers.get(agentId) !== timer) return;
        const now = this.observeClock();
        if (!this.settleDue(t, now.wall, agentId)) {
          if (t.timers.get(agentId) === timer && t.state.targets.get(agentId) === "acked") schedule(1_000, recoveryEnd);
          return;
        }
        if (t.timers.get(agentId) !== timer || t.state.targets.get(agentId) !== "acked") return;
        const pause = this.pause;
        if (recoveryEnd === undefined && pause && armed.mono < pause.to.mono &&
            (crossed(pause.from.mono, pause.to.mono, armed.mono) || crossed(pause.from.wall, pause.to.wall, armed.wall))) {
          const end = { mono: pause.to.mono + 2 * beat, wall: pause.to.wall + 2 * beat };
          const left = timeLeft(end, now);
          if (left > 0) { schedule(left, end); return; }
        }
        if (recoveryEnd) {
          const left = timeLeft(recoveryEnd, now);
          if (left > 0) { schedule(left, recoveryEnd); return; }
        }
        this.input(t, { kind: "timer", timer: "heartbeat", agentId }, now.wall);
      }, Math.ceil(ms));
      if (recoveryEnd !== undefined) this.recoveryEnds.set(timer, recoveryEnd);
      t.timers.set(agentId, timer);
    };
    schedule(lease);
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
   * Lease every target the final state says is still live, and re-arm the deadline and grace.
   */
  armFromState(t: T): void {
    const leases = reduceArmFromState(t.state);
    for (const agentId of leases.dispatch) this.deps.park(t, agentId);
    for (const agentId of leases.ack) this.armAck(t, agentId);
    for (const agentId of leases.heartbeat) this.armHeartbeat(t, agentId);
    // Round 170 review M1: a fan-out whose first answer the replay found keeps its grace window; a
    // window that ended during the restart fires at once instead of waiting for the deadline.
    this.syncTimers(t);
  }
}

export type { OrderEffect, OrderInput, OrderState };
