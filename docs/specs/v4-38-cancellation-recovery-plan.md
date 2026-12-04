# Cancellation Journal Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restart with the committed cancellation of an exact local Order, not an open copy of that work.

**Architecture:** Run a bounded index-page repair before binding listeners, separate from normal tracking recovery. The existing exact journal is the decision source; the close is projected once.

**Tech Stack:** TypeScript, SQLite/JSONL, Vitest, isolated daemon homes.

**Spec:** [v4-38-cancellation-recovery.md](v4-38-cancellation-recovery.md), amended after independent spec review.

## Global Constraints

No wire changes, synthesized replies, new timers, or changes to normal dispatch recovery. Scope is daemon-process interruption after complete writes; not machine/power loss or guaranteed child cancellation.

## Review Focus

- Crash after the close append must not silently pass because the fixture used graceful shutdown.
- A retained durable ack-only row must not reach the runtime as a new Order after reconnect.
- The preceding turn's cancellation must not override a later Order or a committed replacement.
- Existing persisted close identity and time must survive repeated starts.
- Repair failure must happen before the listener comes up.

### Task 1: Repair before registration and dispatch

**Files:** `packages/daemon/src/index.ts`, `packages/daemon/src/daemon.ts`, `tests/followup-recovery.test.ts`.

- [ ] Add a parameterized scratch fixture that throws after `Store.appendEvent` writes `order.cancelled` or `order.closed`. Re-install the captured pre-cancel SQLite row with `Store.putThread` after stopping the first daemon so the close case does not pass due to flush on shutdown. Verify `cancelled`, persisted `closedAt`, correct close IDs, one of each event, zero open recovered Orders, and no redelivery during a same-agent durable reconnect. A fresh Order is the positive delivery control. Another restart retains the close ID/time. Keep the existing newer/replacement controls.
- [ ] Run `npm test -- --maxWorkers=1 tests/followup-recovery.test.ts -t 'interrupted cancellation'`; both indexed-open crash images must fail baseline.
- [ ] Add `Daemon.repairInterruptedCancellations(): void`. Page `store.openThreadsPage` with the stable `(createdAt, threadId)` cursor; require a locally authored exact creation and cancellation, and skip a journaled replacement of the indexed Order. If an owner close exists, apply it and persist the projection without recording it again. Otherwise call the existing event writer to close as `cancelled` without open tracking. Call repair inside the server startup `try` before `startServer` and after TLS Host identity is set; propagate failures through existing startup cleanup.
- [ ] Run `npm test -- --maxWorkers=1 tests/followup-recovery.test.ts tests/intake-recovery.test.ts tests/agent-state-restart.test.ts tests/waiting-for-input.test.ts`; confirm both fault images and controls.
- [ ] Independently review the code and then commit spec, plan, implementation and tests. Rerun the serial release gate before merge.
