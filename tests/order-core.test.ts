import { describe, expect, it } from "vitest";
import type { Order, ThreadEnvelope, ThreadEventBody } from "@cafe/protocol";
import {
  armFromState,
  finalizeReplay,
  initialOrderState,
  reduceOrder,
  type OrderContext,
  type OrderState,
  type OrderTiming,
} from "../packages/daemon/src/domain/order-core.ts";
import { envelope, order as baseOrder } from "./fixtures/envelopes.ts";

const at = 1_700_000_000_000;
const recipient = { id: "a", address: "a@h1", host: "h1" };

const timing: OrderTiming = {
  ackTimeoutMs: 30_000,
  heartbeatIntervalMs: 5_000,
  heartbeatMisses: 3,
  unicastDeadlineMs: 2 * 60 * 60_000,
  broadcastDeadlineMs: 120_000,
  deadlineHardMs: 6 * 60 * 60_000,
  graceMs: 2_000,
};

const order = (extra: Partial<Order> = {}): Order => baseOrder({ body: "q", createdAt: at, ...extra });

let seq = 0;
const env = (event: ThreadEventBody, extra: Partial<ThreadEnvelope> = {}): ThreadEnvelope =>
  envelope(event, { eventId: `e${++seq}`, at: at + seq, ...extra });

function context(overrides: Partial<OrderContext> = {}): OrderContext {
  const assignments = overrides.assignmentIdOf;
  return { now: at, ownOrder: true, assignmentIdOf: assignments ?? (() => undefined), timing, ...overrides };
}

function open(extra: Partial<Order> = {}, init: Parameters<typeof initialOrderState>[1] = {}): OrderState {
  return initialOrderState(order(extra), {
    decision: { targets: ["a"], mode: "unicast", reason: "route", router: "rules", candidates: [] },
    targets: ["a"],
    ...init,
  });
}
const apply = (state: OrderState, input: Parameters<typeof reduceOrder>[1], ctx = context()) => reduceOrder(state, input, ctx);

describe("OrderCore live transitions (§5.3)", () => {
  it("moves acked only from pending and arms a heartbeat lease", () => {
    const { state, effects } = apply(open(), { kind: "event", env: env({ type: "order.acked", agentId: "a" }) });
    expect(state.targets.get("a")).toBe("acked");
    expect(state.lastProgressAt).toBe(at + 1);
    expect(effects).toContainEqual({ kind: "arm-heartbeat", agentId: "a" });
    // A second ack is a no-op.
    const again = apply(state, { kind: "event", env: env({ type: "order.acked", agentId: "a" }) });
    expect(again.effects).toEqual([]);
    expect(again.state.targets.get("a")).toBe("acked");
  });

  it("gives the work its own time, however long the Order waited (#552)", () => {
    const hour = 60 * 60_000;
    const cap = timing.deadlineHardMs!;
    const reply = (state: OrderState, when: number, queued?: true) =>
      apply(state, { kind: "event", env: env({ type: "order.replied", agentId: "a", text: "note", final: false, ...(queued ? { queued } : {}) }, { at: when }) }).state;
    const begin = (state: OrderState, when: number) => apply(state, { kind: "event", env: env({ type: "order.started", agentId: "a" }, { at: when }) }).state;
    const beat = (state: OrderState, when: number) => apply(state, { kind: "event", env: env({ type: "order.heartbeat", agentId: "a" }, { at: when }) }).state;

    let state = apply(open(), { kind: "event", env: env({ type: "order.acked", agentId: "a" }) }).state;
    // Received only: one day for the wait.
    expect(beat(state, at + 23.5 * hour).deadlineAt).toBe(at + 24 * hour);
    state = begin(state, at);
    // Ordinary progress never moves the cap.
    state = beat(reply(state, at + hour), at + 5.9 * hour);
    expect(state.deadlineAt).toBe(at + cap);
    // Queued: the idle window, and one day for the wait. A progress note is not the start of the work.
    state = beat(reply(reply(state, at + 5.9 * hour, true), at + 7 * hour), at + 20 * hour);
    expect(state.deadlineAt).toBe(at + 20 * hour + timing.unicastDeadlineMs);
    expect(beat(state, at + 29.5 * hour).deadlineAt).toBe(at + 5.9 * hour + 24 * hour);
    // Its turn: the cap runs from the start of the work, once.
    const waiting = state;
    state = beat(reply(begin(state, at + 21 * hour), at + 22 * hour), at + 26.5 * hour);
    expect(state.deadlineAt).toBe(at + 21 * hour + cap);
    // The next candidate waits for a turn of its own.
    const moved = apply({ ...waiting, candidates: ["b"] }, { kind: "event", env: env({ type: "order.declined", agentId: "a", reason: "shutting down" }, { at: at + 21 * hour }) });
    expect(moved.effects).toContainEqual({ kind: "dispatch", agentId: "b" });
    expect(moved.state.hardDeadlineAt).toBe(at + 21 * hour + 24 * hour);
    // The caller's own deadline is absolute, queued or not.
    const bounded = apply(open({ deadlineMs: hour }), { kind: "event", env: env({ type: "order.acked", agentId: "a" }) }).state;
    expect(reply(bounded, at + 1, true).deadlineAt).toBe(at + hour);
  });

  it("treats a heartbeat as progress only from acked and re-arms the lease", () => {
    const pending = apply(open(), { kind: "event", env: env({ type: "order.heartbeat", agentId: "a" }) });
    expect(pending.effects).toEqual([]);
    const acked = apply(open(), { kind: "event", env: env({ type: "order.acked", agentId: "a" }) }).state;
    const beatEnv = env({ type: "order.heartbeat", agentId: "a" });
    const beat = apply(acked, { kind: "event", env: beatEnv });
    expect(beat.effects).toContainEqual({ kind: "arm-heartbeat", agentId: "a" });
    expect(beat.state.lastProgressAt).toBe(beatEnv.at);
  });

  it("closes done on a final reply, marks the target done, and arms grace for a fan-out", () => {
    const state = open({}, { decision: { targets: ["a", "b"], mode: "multicast", reason: "fan", router: "rules", candidates: [] }, targets: ["a", "b"] });
    const replyEnv = env({ type: "order.replied", agentId: "a", text: "done", final: true });
    const { state: next, effects } = apply(state, { kind: "event", env: replyEnv });
    expect(next.targets.get("a")).toBe("done");
    expect(next.replied).toBe(true);
    expect(next.graceAt).toBe(replyEnv.at + timing.graceMs);
    expect(next.status).toBe("open");
    expect(effects).toContainEqual({ kind: "clear", agentId: "a" });
  });

  it("does not arm grace for collect: all, and closes only when every target settled", () => {
    const state = open({ collect: "all" }, { decision: { targets: ["a", "b"], mode: "multicast", reason: "fan", router: "rules", candidates: [] }, targets: ["a", "b"] });
    const { state: next } = apply(state, { kind: "event", env: env({ type: "order.replied", agentId: "a", text: "done", final: true }) });
    expect(next.graceAt).toBeUndefined();
    expect(next.status).toBe("open");
    const { state: closed, effects } = apply(next, { kind: "event", env: env({ type: "order.declined", agentId: "b", reason: "x", skipped: true }) });
    expect(closed.targets.get("b")).toBe("done");
    expect(closed.status).toBe("done");
    expect(effects).toContainEqual({ kind: "close", status: "done" });
  });

  it("re-arms the heartbeat lease for a non-final reply", () => {
    const state = apply(open(), { kind: "event", env: env({ type: "order.acked", agentId: "a" }) }).state;
    const { effects } = apply(state, { kind: "event", env: env({ type: "order.replied", agentId: "a", text: "working", final: false }) });
    expect(effects).toContainEqual({ kind: "arm-heartbeat", agentId: "a" });
  });

  it("ignores a decline from an agent that is not a target", () => {
    const { state, effects } = apply(open(), { kind: "event", env: env({ type: "order.declined", agentId: "z", reason: "not mine" }) });
    expect(state.targets.has("z")).toBe(false);
    expect(effects).toEqual([]);
  });

  it("falls back to the next candidate when a unicast target declines", () => {
    const state = open({}, { decision: { targets: ["a"], mode: "unicast", reason: "r", router: "rules", candidates: ["b"] }, targets: ["a"] });
    const { state: next, effects } = apply(state, { kind: "event", env: env({ type: "order.declined", agentId: "a", reason: "not mine" }) });
    expect(effects).toContainEqual({ kind: "dispatch", agentId: "b" });
    expect(next.candidates).toEqual([]);
    expect(next.status).toBe("open");
  });

  it("fails a target only for its current assignment", () => {
    const ctx = context({ assignmentIdOf: () => "as-1" });
    const stale = apply(open(), { kind: "event", env: env({ type: "order.dispatch-failed", agentId: "a", assignmentId: "as-0", reason: "gone" }) }, ctx);
    expect(stale.state.targets.get("a")).toBe("pending");
    const current = apply(open(), { kind: "event", env: env({ type: "order.dispatch-failed", agentId: "a", assignmentId: "as-1", reason: "gone" }) }, ctx);
    expect(current.state.targets.get("a")).toBe("failed");
  });

  it("records a failed target from an order.failed event without appending a duplicate", () => {
    const { state, effects } = apply(open(), { kind: "event", env: env({ type: "order.failed", agentId: "a", reason: "boom" }) });
    expect(state.targets.get("a")).toBe("failed");
    expect(effects.some((e) => e.kind === "emit")).toBe(false);
    expect(state.status).toBe("failed");
  });

  it("closes a notice done on its deadline regardless of acked progress", () => {
    const state = open({ kind: "notice" });
    const { state: next, effects } = apply(state, { kind: "timer", timer: "deadline" }, context({ now: at + timing.broadcastDeadlineMs }));
    expect(next.status).toBe("done");
    expect(effects).toContainEqual({ kind: "close", status: "done" });
  });

  it("records collect:all deadline silences as skipped declines, not failures", () => {
    const state = open({ collect: "all" }, { decision: { targets: ["a", "b"], mode: "multicast", reason: "fan", router: "rules", candidates: [] }, targets: ["a", "b"] });
    const { state: next, effects } = apply(state, { kind: "timer", timer: "deadline" });
    expect(next.targets.get("a")).toBe("done");
    expect(effects).toContainEqual({ kind: "emit", event: { type: "order.declined", agentId: "a", reason: "deadline_idle", unavailable: true, skipped: true } });
    // Nobody ever answered: a skip is not an answer, so the Order itself closes failed (live: settledStatus).
    expect(next.status).toBe("failed");
  });

  it("marks silent targets skipped when grace expires without booking a decline", () => {
    const state = { ...open({}, { decision: { targets: ["a", "b"], mode: "multicast", reason: "fan", router: "rules", candidates: [] }, targets: ["a", "b"] }), graceAt: at };
    const { state: next, effects } = apply(state, { kind: "timer", timer: "grace" });
    expect(next.targets.get("b")).toBe("done");
    expect(next.graceAt).toBeUndefined();
    expect(effects).toContainEqual({ kind: "emit", event: { type: "order.declined", agentId: "b", reason: "skipped: another Barista answered first", unavailable: true, skipped: true } });
  });

  it("probes and fails a silent target on ack timeout, but retries a clarification", () => {
    const sent = (state: OrderState) => apply(state, { kind: "command", command: "dispatch-verified", agentId: "a" }).state;
    const failed = apply(sent(open()), { kind: "timer", timer: "ack", agentId: "a" });
    expect(failed.effects).toContainEqual({ kind: "probe", agentId: "a" });
    expect(failed.state.targets.get("a")).toBe("failed");
    const retried = apply(sent(open({ clarificationRecipient: recipient })), { kind: "timer", timer: "ack", agentId: "a" });
    expect(retried.effects).toContainEqual({ kind: "retry-ack", agentId: "a" });
    expect(retried.state.targets.get("a")).toBe("pending");
    // Round 102: the retry is a new hand-off, so the target is no longer sent (a wake may redeliver it).
    expect(retried.state.sent.has("a")).toBe(false);
  });

  it("Round 102: a target never sent has no lease to miss unless a fallback candidate can take over", () => {
    const unsent = apply(open(), { kind: "timer", timer: "ack", agentId: "a" });
    expect(unsent.effects).toEqual([]);
    expect(unsent.state.targets.get("a")).toBe("pending");
    const withCandidate = open({}, { decision: { targets: ["a"], mode: "unicast", reason: "route", router: "rules", candidates: ["b"] } });
    const fellBack = apply(withCandidate, { kind: "timer", timer: "ack", agentId: "a" });
    expect(fellBack.state.targets.get("a")).toBe("failed");
    expect(fellBack.effects).toContainEqual({ kind: "emit", event: { type: "order.failed", agentId: "a", reason: "recipient unavailable after restart" } });
    expect(fellBack.effects).toContainEqual({ kind: "dispatch", agentId: "b" });
  });

  it("Round 102: sent follows the hand-off and the journal's delivery for the current assignment", () => {
    const ctx = context({ assignmentIdOf: () => "as-2" });
    const stale = apply(open(), { kind: "event", env: env({ type: "order.delivered", agentId: "a", assignmentId: "as-1" }) }, ctx);
    expect(stale.state.sent.has("a")).toBe(false);
    // Any Host: the assignment binds the target Host, the (possibly empty) registry does not.
    const delivered = apply(open(), { kind: "event", env: env({ type: "order.delivered", agentId: "a", assignmentId: "as-2" }, { host: "elsewhere" }) }, ctx);
    expect(delivered.state.sent.has("a")).toBe(true);
    const restarted = apply(delivered.state, { kind: "command", command: "dispatch-start", agentId: "a" }, ctx);
    expect(restarted.state.sent.has("a")).toBe(false);
    const verified = apply(restarted.state, { kind: "command", command: "dispatch-verified", agentId: "a" }, ctx);
    expect(verified.state.sent.has("a")).toBe(true);
    const lost = apply(verified.state, { kind: "command", command: "unsent", agentId: "a" }, ctx);
    expect(lost.state.sent.has("a")).toBe(false);
    expect(lost.effects).toEqual([{ kind: "clear", agentId: "a" }]);
  });

  it("fails a target that misses heartbeats", () => {
    const state = apply(open(), { kind: "event", env: env({ type: "order.acked", agentId: "a" }) }).state;
    const { state: next } = apply(state, { kind: "timer", timer: "heartbeat", agentId: "a" });
    expect(next.targets.get("a")).toBe("failed");
  });

  it.each([false, true])("never reroutes accepted work after liveness loss (started=%s)", (started) => {
    const routed = open({}, { decision: { targets: ["a"], mode: "unicast", reason: "route", router: "rules", candidates: ["b"] } });
    const state = apply(routed, { kind: "event", env: env({ type: started ? "order.started" : "order.acked", agentId: "a" }) }).state;
    const lost = apply(state, { kind: "timer", timer: "heartbeat", agentId: "a" });
    const disconnected = apply(state, { kind: "command", command: "fail-target", agentId: "a", reason: "agent disconnected", emit: true });
    const replay = apply(state, { kind: "event", env: env({ type: "order.failed", agentId: "a", reason: "lost (missed heartbeats)" }) });
    for (const verdict of [lost, disconnected, replay]) {
      expect(verdict.state.status).toBe("failed");
      expect(verdict.effects).not.toContainEqual({ kind: "dispatch", agentId: "b" });
      expect(verdict.effects).toContainEqual({ kind: "close", status: "failed" });
    }
  });

  it("does not dispatch a previously assigned legacy fallback again after replay", () => {
    const prior = open({}, { decision: { targets: ["a"], mode: "unicast", reason: "route", router: "rules", candidates: ["b", "c"] }, targets: ["a", "b"] });
    const inputs: ThreadEventBody[] = [
      { type: "order.acked", agentId: "a" },
      { type: "order.failed", agentId: "a", reason: "lost (missed heartbeats)" },
      { type: "order.assigned", assignment: { targetAgentId: "b", assignmentId: "b1", targetHostId: "h", bodyHash: "0".repeat(64) } },
      { type: "order.acked", agentId: "b" },
    ];
    const ctx = context({ assignmentIdOf: (id) => id === "b" ? "b1" : undefined });
    const replay = inputs.reduce((state, event) => apply(state, { kind: "event", env: env(event, { host: state.order.from.host }) }, ctx).state, prior);
    const result = apply(replay, { kind: "event", env: env({ type: "order.declined", agentId: "b", reason: "not my topic" }) });
    expect(result.effects.filter((effect) => effect.kind === "dispatch")).toEqual([{ kind: "dispatch", agentId: "c" }]);
  });

  it("does not replace the ACK lease with a heartbeat lease for unaccepted interim replies", () => {
    const interim = apply(open(), { kind: "event", env: env({ type: "order.replied", agentId: "a", text: "progress", final: false }) });
    expect(interim.state.targets.get("a")).toBe("pending");
    expect(interim.effects).not.toContainEqual({ kind: "arm-heartbeat", agentId: "a" });
  });

  it("does not renew a lease with a heartbeat from an obsolete assignment", () => {
    const ctx = context({ assignmentIdOf: () => "current" });
    const state = apply(open(), { kind: "event", env: env({ type: "order.acked", agentId: "a" }) }, ctx).state;
    const old = apply(state, { kind: "event", env: env({ type: "order.heartbeat", agentId: "a", assignmentId: "old" }) }, ctx);
    expect(old.effects).toEqual([]);
    expect(old.state.lastProgressAt).toBe(state.lastProgressAt);
  });

  it("ignores every input after the Order closed", () => {
    const state = { ...open(), status: "done" as const };
    for (const input of [
      { kind: "event", env: env({ type: "order.acked", agentId: "a" }) },
      { kind: "timer", timer: "ack", agentId: "a" },
      { kind: "command", command: "fail-target", agentId: "a", reason: "late", emit: true },
      { kind: "command", command: "dispatch-start", agentId: "b" },
      { kind: "resume" },
    ] as const) {
      expect(apply(state, input as never)).toEqual({ state, effects: [] });
    }
  });

  it("keeps the clarification host filter: an ack from another Host does not move the target", () => {
    const state = open({ clarificationRecipient: recipient });
    const { state: next, effects } = apply(state, { kind: "event", env: env({ type: "order.acked", agentId: "a" }, { host: "h2" }) });
    expect(next.targets.get("a")).toBe("pending");
    expect(effects).toEqual([]);
  });

  it("does not drive the machine on a replica", () => {
    const { state } = apply(open(), { kind: "event", env: env({ type: "order.acked", agentId: "a" }) }, context({ ownOrder: false }));
    expect(state.targets.get("a")).toBe("pending");
  });

  it("cancels through the one terminal exit", () => {
    const { state, effects } = apply(open(), { kind: "command", command: "cancel" });
    expect(state.status).toBe("cancelled");
    expect(effects).toContainEqual({ kind: "close", status: "cancelled" });
  });
});

describe("OrderCore replay rules", () => {
  it("resume gives a fresh idle window only while a target is still acked", () => {
    const acked = apply(open(), { kind: "event", env: env({ type: "order.acked", agentId: "a" }) }).state;
    const resumed = apply(acked, { kind: "resume" }, context({ now: at + 10 * 60_000 }));
    expect(resumed.state.lastProgressAt).toBe(at + 10 * 60_000);
    const pending = open();
    const untouched = apply(pending, { kind: "resume" }, context({ now: at + 10 * 60_000 }));
    expect(untouched.state.lastProgressAt).toBeUndefined();
  });

  it("finalizeReplay closes a needsHuman order done, never failed", () => {
    const state = initialOrderState(order({ needsHuman: true }));
    const { state: next, effects } = finalizeReplay(state, context());
    expect(next.status).toBe("done");
    expect(effects).toContainEqual({ kind: "close", status: "done" });
  });

  it("finalizeReplay fails an order that never got a route", () => {
    const state = initialOrderState(order());
    const { state: next, effects } = finalizeReplay(state, context());
    expect(next.status).toBe("failed");
    expect(effects).toContainEqual({ kind: "emit", event: { type: "order.failed", reason: "daemon restarted before routing finished" } });
    expect(effects).toContainEqual({ kind: "close", status: "failed" });
  });

  it("finalizeReplay keeps a notice with a committed abstention failed (#331)", () => {
    const unresolved = initialOrderState(order({ kind: "notice" }));
    const routed = env({ type: "order.routed", decision: { targets: [], noOwner: true, mode: "unicast", router: "llm", candidates: [], reason: "no responsible Barista" } });
    const { state } = apply(unresolved, { kind: "event", env: routed });
    const replay = finalizeReplay(state, context());
    expect(replay.state.status).toBe("failed");
    expect(replay.effects).toEqual([{ kind: "close", status: "failed" }]);
  });

  it("finalizeReplay settles a fully answered order that lost its close", () => {
    const state = apply(open(), { kind: "event", env: env({ type: "order.replied", agentId: "a", text: "done", final: true }) }).state;
    expect(state.status).toBe("done"); // live semantics settle inside the reducer
    const { state: next, effects } = finalizeReplay(state, context());
    expect(next.status).toBe("done");
    // The fold settled it; the close is re-minted so the shell can perform its terminal cleanup.
    expect(effects).toContainEqual({ kind: "close", status: "done" });
  });

  it("arms leases from the final state and never arms grace", () => {
    const state = { ...open({}, { targets: ["a", "b"] }), graceAt: at + 5_000, targets: new Map([["a", "acked"], ["b", "pending"]]) as OrderState["targets"] };
    expect(armFromState(state)).toEqual({ dispatch: ["b"], ack: [], heartbeat: ["a"] });
    expect(armFromState({ ...state, sent: new Set(["b"]) })).toEqual({ dispatch: [], ack: ["b"], heartbeat: ["a"] });
    // An unsent target with a fallback candidate also gets the one reconnect window.
    const fallback = { ...state, candidates: ["c"] };
    expect(armFromState(fallback)).toEqual({ dispatch: ["b"], ack: ["b"], heartbeat: ["a"] });
  });
});
