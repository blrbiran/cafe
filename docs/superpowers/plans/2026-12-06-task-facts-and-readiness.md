# Cafe Round 70 Query and Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove a bounded-read algorithm for the truncated Thread task branch; close fresh Order ingress during legacy startup recovery.

**Architecture:** The query candidate lives only in a standalone scratch experiment and preserves the selected set. HTTP and WS share one guard ahead of `createOrder` writes; recovery failure uses the ordinary daemon teardown.

**Tech Stack:** TypeScript, Node `node:sqlite`, Vitest.

**Spec:** [Round 70 reviewed design](../specs/2026-12-06-task-facts-and-readiness-design.md)

## Global Constraints

- Event authority remains JSONL, with no product schema, backfill, protocol, identity or permission migration. Do not merge either historical experiment branch.
- No real Home in measurement or fault injection; loopback only, no paid Cafe models.
- Do not imply the fresh-Order gate controls re-delivery or proves journal/metadata completeness.

## Review Focus

- A dropped or duplicated readiness transition must not admit Orders while the listener is already serving health.
- A rejected keyed request must not write a human principal or later produce an idempotency conflict.
- Resume after startup cleanup must reacquire the real lock and rebind the exact port.
- The cutoff is ranked over all selected rows, is inclusive for open evidence, and must update at threshold transitions.
- The experiment never changes the exact historical selector or asserts a production latency or RSS peak.

---

**Execution record:** Task 1’s original fixtures failed on the old code (HTTP 200 during startup and a retained lock after failure). The gate and follow-up cleanup regressions passed the focused run (16 tests across readiness, failover, Order baseline and update). Task 2’s three-arm script ran successfully, including the wrong-cutoff negative control and the strict standalone typecheck. The rejected prototype remains local and is not an implementation stage for this plan.

### Task 1: Legacy startup intake gate

**Files:** `tests/order-recovery-readiness.test.ts`, `packages/daemon/src/{daemon,index,server}.ts`.

**Interfaces:** `DaemonOptions.recoveringOrders?: boolean`, `Daemon.orderRecovery: "recovering" | "complete"`, `Daemon.finishOrderRecovery(): void`. `/api/health` adds `orderRecovery`, and HTTP 503 / WS `not_ready` is retryable by the caller.

- [x] **Write tests:** Pause `Supervisor.restore` with a controlled promise, get the actual port from the listener log, use HTTP and registered WS, and expect immediate refusal, zero Orders and no rejected caller principal. Release real startup, submit same keys and verify one Order per entry. Verify fresh versus existing keyed WS requests while draining. Separately inject `Daemon.recover` failure with an open socket, verify it closes and restart on the same Home and port.
- [x] **RED:** `npx vitest run tests/order-recovery-readiness.test.ts`; expect `not_ready` missing and failed recovery leaves the existing listener or lock.
- [x] **Implement:** Run with the guard closed from construction, check `createOrder` before principal resolution, open after `recover()` returns. Share stop sequence for failed recovery, attempt all teardown steps, preserve original error. Do not gate delivery or change existing backfills.
- [x] **GREEN:** `npx vitest run tests/order-recovery-readiness.test.ts tests/update.test.ts tests/order-authority-baseline.test.ts`; expect zero failures.
- [x] **Commit** guard, tests and reviewed design after reviewing the diff.

### Task 2: Scratch high-fan-out algorithm

**Files:** `scripts/perf-task-fanout.ts` only.

**Interfaces:** `node scripts/perf-task-fanout.ts` emits three, nine-sample comparisons and asserts semantic parity; `--check-only` skips timed measurements.

- [x] Write deterministic fixture checks: 200 parents; four tied high-fan-out parents; boundary at ranks 9,999/10,000/10,001; adjacent/newer/older updates, latest/earlier turns, unclear versus answered clarifications, terminal parent with open work. Compare the exact boundary key and status to the real Store selector and reducer. A deliberately wrong boundary must fail the same check.
- [x] Implement the scratch-only candidate with range seeks for adjacent keys and inclusive selected eligible-open lookup; update the cutoff and row changes in one transaction. Benchmark legacy, complete sort index and incremental boundary serially. Record elapsed, RSS measurement scope and representative mutation cost; no CI wall-clock assertions.
- [x] **Verify:** script exits 0 with verified fixture dimensions and matching statuses for all arms. **Commit** the experiment and plan after reviewing the diff.

### Task 3: Final review, verification and handoff

- [x] Request fresh read-only branch review. The important findings reproduced before fixing: a second metadata write failure must not strand timers/SQLite, and a second `stop()` call must not release a replacement daemon's lock. The final failure fixture observes Supervisor shutdown, a failed cleanup write, open socket closure and reuse of the same port. The low-priority `--check-only` write-sampling nit is deferred; its read timing loop is skipped and it emits no write timings.
- [x] Run typechecks, full suite, offline routing and isolated release smoke where available. Final serial suite: 265 files, 1,588 passed, 2 skipped; offline routing: 67/67. Cached offline package smoke ran the installed-runtime probes. See the Round 70 handoff for warnings and boundaries.
- [x] Update the existing roadmap and bounded Round 70 handoff (no fixed HEAD). Integrate only the verified branch, by fast-forward and the user-authorized ordinary push; check the actual GitHub ref independently of the handoff. Ledger recommendations are advisory only; do not read or edit the external ledger.
