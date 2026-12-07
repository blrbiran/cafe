# Phase 3 OrderCore Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One pure `reduceOrder(state, input, ctx)` drives both live Order delivery and restart replay; delete `track()`/`targetFailed()`/`finishGrace()`/`finishOnDeadline()`/`maybeClose()` and `recover()`'s per-target replay loop.

**Architecture:** The reducer lives in `packages/daemon/src/domain/order-core.ts` (pure, protocol-only imports, enforced by `tests/architecture-boundaries.test.ts`). The daemon shell keeps timers, peers, and Store; it sends every mutation path through `orderInput()` and executes declarative effects. Replay folds the journal through the same reducer and mints only the terminal events the journal lacks.

**Tech Stack:** TypeScript (Node ≥ 22.19 type stripping), vitest, SQLite (unchanged).

**Spec:** `docs/superpowers/specs/2026-12-07-cafe-order-core-phase3-design.md` (rev.2, independent review rev.1→rev.2 recorded in §11).

## Global Constraints

- No product-behaviour change, no protocol/schema change, no UI change.
- Live and replay semantics are unified on **live** semantics; the three declared divergences are asserted in `tests/order-recovery-answers.test.ts` (`APPLY_LIVE_SEMANTICS` flips in Task 4).
- The fixture `tests/fixtures/order-recovery-answers.json` is **never re-recorded**; a diff not declared in `INTENDED_CHANGES` is a regression.
- Determinism: reducer unit tests never read the wall clock; time enters via `ctx.now` / `env.at`.
- Every task ends with `npm test` green (or the smallest affected slice while iterating) and one commit.

## Review Focus

- A `timer` input that arrives after the Order closed (late `setTimeout`) must be a no-op, not a second close.
- A clarification Order's `ack` timeout must retry dispatch, never fail the target (today `armAck` branches on `clarificationRecipient`).
- `recover()` of a replaced Order whose meta still points at the previous Order must resume the undelivered replacement target.
- `needsHuman` must recover as `done`, never `failed` (its `targets` is empty and `replied` is false).
- Grace must not be re-armed on replay: a long downtime must not immediately skip silent targets.

---

### Task 1: Pure reducer + unit tests

**Files:**
- Create: `packages/daemon/src/domain/order-core.ts`
- Test: `tests/order-core.test.ts`

**Interfaces:**
- Produces:
  - `type TargetPhase = "pending" | "acked" | "done" | "failed"`
  - `interface OrderState { order: Order; decision?: RoutingDecision; targets: Map<string, TargetPhase>; candidates: string[]; replied: boolean; status: "open" | "done" | "failed" | "cancelled"; lastProgressAt?: number; hardDeadlineAt?: number; deadlineAt?: number; graceAt?: number }`
  - `interface OrderTiming` (fields: `ackTimeoutMs`, `heartbeatIntervalMs`, `heartbeatMisses`, `unicastDeadlineMs`, `deadlineIdleMs?`, `broadcastDeadlineMs`, `deadlineHardMs?`, `graceMs`, `agentProbeMs`)
  - `interface OrderContext { now: number; ownOrder: boolean; assignmentIdOf(agentId: string): string | undefined; hostOf(agentId: string): string | undefined; timing: OrderTiming }`
  - `type OrderInput` — event / timer / command (`dispatch-start`, `dispatch-verified`, `fail-target`, `ensure-target`, `cancel`) / `resume`
  - `type OrderEffect = { kind: "emit"; event: ThreadEventBody } | { kind: "dispatch"; agentId: string } | { kind: "probe"; agentId: string } | { kind: "arm-ack"; agentId: string } | { kind: "arm-heartbeat"; agentId: string } | { kind: "retry-ack"; agentId: string } | { kind: "clear"; agentId?: string } | { kind: "close"; status: "done" | "failed" | "cancelled" }`
  - `initialOrderState(order, init: { decision?; targets?; deadlineAt?; hardDeadlineAt? }): OrderState`
  - `reduceOrder(state, input, ctx): { state; effects }`
  - `finalizeReplay(state, ctx): { state; effects }`
  - `settledStatus` reused from `./settlement.ts`.

- [x] **Step 1: Write the failing tests** in `tests/order-core.test.ts`: one `it` per §5.3 row — acked-from-pending only; heartbeat only from acked and counts progress; final reply → done+replied+grace only when multicast not collect:all; non-final reply arms heartbeat; declined from pending/acked only and dispatches next candidate on unicast; dispatch-failed only with matching assignment; `fail-target` marks failed; deadline idle/hard/notice/collect-all skip semantics; grace marks skipped without bookkeeping; ack timeout probes then fails (non-clarification); clarification ack timeout emits `retry-ack`; closed state ignores every later input; `resume` sets `lastProgressAt = now` only when some target is acked.
- [x] **Step 2: Run `npx vitest run tests/order-core.test.ts`** — expect failure (module missing).
- [x] **Step 3: Implement `order-core.ts`** with the shapes above; transitions in one `switch`; deadline computation in one helper reproducing `armDeadline` (notice and broadcast from `createdAt`, explicit `deadlineMs` absolute, unicast idle from `lastProgressAt`, `hardDeadlineAt` cap); comment each branch with the live code it replaces.
- [x] **Step 4: Run the unit test** — expect PASS.
- [x] **Step 5: Commit** `feat(domain): add pure OrderCore reducer`.

---

### Task 2: Live wiring — shell sends inputs, reducer owns transitions

**Files:**
- Modify: `packages/daemon/src/daemon.ts` (`Tracking`, `publishRecordedEvent`, `dispatch`, `commitAssignment`, `deliver` paths, timer callbacks, `onPeerClosed`, `agentEvent`, `cancel`, `cascadeCancel`, creation paths)
- Test: existing lifecycle suites unchanged; `tests/stop-peer-close.test.ts` / `tls-child.test.ts` / `host-assignment-relay.test.ts` white-box casts updated to `t.state.targets` only.

**Interfaces:**
- Consumes: Task 1's reducer and types.
- Produces on `Daemon`: `private orderInput(t, input, opts?): void`, `private orderContext(): OrderContext`, `private runOrderEffects(t, effects): void`, `private closeOrder(t, status): void`, `private syncOrderTimers(t): void`.

- [x] **Step 1: Add `state: OrderState` to `Tracking`; convert every read/write of `targets`/`candidates`/`replied`/`status`/`lastProgressAt`/`hardDeadlineAt`/`deadlineAt` to the state field** (grep `t.targets`, `t.status`, `t.replied`, `t.candidates`).
- [x] **Step 2: `orderInput` = reduce → assign `t.state` → `runOrderEffects` → `syncOrderTimers`; `runOrderEffects` maps effects: emit (internal events with `skipTrack` as today), dispatch, probe (skip when busy), arm-ack/arm-heartbeat/clear (setTimeout handles), retry-ack (clarification branch of today's `armAck`), close (`closeOrder`).**
- [x] **Step 3: Route every mutation path through inputs**: `dispatch()` sends `dispatch-start` before its I/O and `dispatch-verified` after commit/deliver; the 7 synchronous `targetFailed` calls become `fail-target` inputs; `onPeerClosed` sends `fail-target`; `agentEvent` sends `ensure-target`; `cancel`/`cascade` send `cancel`; creation sets `initialOrderState` and lets the `order.routed` event set decision/targets/deadline, sending `timer:deadline` when the route is already expired.
- [x] **Step 4: Delete `track`, `targetFailed`, `finishGrace`, `finishOnDeadline`, `maybeClose`; `armDeadline`/`armGrace` read `state.deadlineAt`/`state.graceAt`; timer callbacks send `timer` inputs.**
- [x] **Step 5: Run `deadline-progress`, `routing-grace`, `unicast-deadline`, `notice-close`, `e2e`, `stop-peer-close`** — expect PASS; then `npm run typecheck`.
- [x] **Step 6: Commit** `refactor(order): route live delivery through OrderCore`.

---

### Task 3: Replay wiring — fold + finalizeReplay

**Files:**
- Modify: `packages/daemon/src/daemon.ts` (`recover()` and helpers)
- Test: `tests/order-recovery-answers.test.ts`, `intake-recovery`, `followup-recovery`, `order-recovery-readiness`

**Interfaces:**
- Consumes: Task 1's `initialOrderState`/`reduceOrder`/`finalizeReplay`; Task 2's `orderInput` executor pieces.

- [x] **Step 1: `recover()` builds `initialOrderState(order, { decision: journalDecision, targets, deadlineAt })`, folds events, sends `resume`, calls `finalizeReplay`, assigns `t.state`, runs its `emit`/`clear` effects, then `armFromState`.**
- [x] **Step 2: `finalizeReplay` returns three terminal cases: needsHuman → done; no decision and no clarification route → `order.failed("daemon restarted before routing finished")` + close failed; settled → close that status. It never arms grace.**
- [x] **Step 3: Keep the shell-only replay steps: `resumeReplacementDispatch` for an undelivered replaced target, `acceptAgentFinal`, historical `recordOutcome`; delete the per-target loop, `lastProgressAt` backfill and deadline recomputation.**
- [x] **Step 4: Flip `APPLY_LIVE_SEMANTICS = true`** in `tests/order-recovery-answers.test.ts`.
- [x] **Step 5: Run the recovery suites** — expect PASS with the three declared rows changed.
- [x] **Step 6: Commit** `refactor(order): fold recovery through OrderCore`.

---

### Task 4: `newThreadMeta` factory

**Files:**
- Modify: `packages/daemon/src/domain/thread-state.ts` (or new `domain/thread-meta.ts`), `daemon.ts:6699-6735`
- Test: existing `journal-answers`, `thread-paging`, `order-facts`

- [x] **Step 1: Move meta creation into `newThreadMeta(env, file)` in domain; `updateMeta` calls it and then `applyThreadState`; delete the duplicated initial fields.**
- [x] **Step 2: Run affected suites + full `npm test`; typecheck.**
- [x] **Step 3: Commit** `refactor(thread): create ThreadMeta in one place`.

---

### Task 5: Bookkeeping and docs

- [x] **Step 1: Run the full gate**: `npm test`, `npm run typecheck`, `npm run routing:eval`, `npm run check --workspace @cafe/web && npm run build:web`, `node scripts/authority-drill.ts`.
- [x] **Step 2: Record the line ledger** (`daemon.ts` before/after, deleted methods, net delta) in the execution doc and handoff.
- [x] **Step 3: Commit** docs.

## Self-Review

- Spec §1 goal 4 mentions an `arm` effect; the plan replaces it with explicit `arm-ack`/`arm-heartbeat` plus deadline/grace sync from state — recorded here as the resolution (review finding N6).
- Spec §5.2 branch 2 keys off "no routed event"; the plan keys off `state.decision` / journal decision, which is also correct for a replacement whose route is synthesized from `created.decision` (review finding N4).
- Live creation is covered by `initialOrderState` + the `order.routed` event + `dispatch-start` (review finding N2); `ensure-target` covers `agentEvent:1811` (N3).
- Clarification ack timeout is a distinct `retry-ack` effect, not `probe`+fail (N5).

---

## Outcome (2026-12-07)

All five tasks landed on `refactor/319-phase3-ordercore`; see
[Round 87 execution record](2026-12-07-round-87-execution.md). Measured ledger: product +362,
tests +305, `daemon.ts` −65. The plan's +70..150 estimate was too low; the reducer plus effects
and the 23 unit tests cost more than the deleted 210 lines. This slice buys one implementation
and a provable replay equivalence, not line count.
