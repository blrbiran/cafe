# Cafe Round 69 Query and Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reduce per-list overhead while preserving the exact local and remote projection contracts; record meaningful JSONL baselines for the next recovery increment.

**Architecture:** Fetch persisted current parent metadata in groups, then reuse the two existing ordered child statements. Do not render children to calculate status. Read list evidence after the Root await. Recovery measurement changes no admission rule.

**Tech Stack:** TypeScript, Node >=22.19, node:sqlite, Vitest, real HTTP and WebSocket.

**Spec:** [Query and recovery design](../specs/2026-12-05-query-recovery-design.md), independently reviewed and revised.

## Global Constraints

- JSONL remains authoritative; no schema/index change, production migration or protocol bump. No live home or model execution.
- Keep exact selector ordering, Thread cap of 10,000 and exact cap of 10,001. Preserve precedence and field omission. Statement counts are not row counts.

## Review Focus

- An old Order and the latest Order can be present in the same input, with repeated keys and unchanged output order.
- Two parents can have a child referencing the same Order ID. Keep parent Thread in the selector.
- A same-time child outside the legacy Thread cap must not affect `working` or the visibility of a sibling parent.
- A parent can change during the Root await; cache-first scope selection must occur after it. The original parent view still provides the output Order ID and fields.
- A probe must observe both daemon startup and a real Order/worker result. Label unobserved readiness and projection completion as unmeasured.

### Task 1: Preserve list states with fewer redundant reads

**Files:** `packages/daemon/src/{store,daemon}.ts`, `tests/task-list-projection.test.ts`.

**Interfaces:** `Store.currentOrderIds(threadIds: readonly string[]): Map<string, string>`; existing `listThreadsByParent` and `listThreadsByParentOrder` unchanged publicly. `Daemon.projectTaskMetas` remains asynchronous.

- [ ] Seed 65 persisted parents; include repeat and historical inputs, exact parent/Order collisions across two parents, an unanswered clarification, and a missing parent. Check output position, correct status, pending count/omission, and assert at most five SQL preparations for the snapshot scope lookups and child selectors. Run `npm test -- tests/task-list-projection.test.ts` and observe the old projection exceed the prepare bound.
- [ ] Add 10,001 tied child rows with an open row outside the existing Thread window and one unrelated open child in the same view. Pin status `unknown` with partial counts omitted for the first parent and `working` with 1 pending for the second. Assert ordering and reuse HTTP/Root existing coverage. Add a suspended Root response test, update the live `metas` entry before completing the RPC, and assert the original input fields with historical child scope.
- [ ] Make `currentOrderIds` query primary keys in slices of 32, keyed by the selected SQL ID and decoded by `threadMeta`; retain only each current Order ID. Cache the two no-cursor selects per Store; keep the exact SQL text. In `projectTaskMetas` call the batch after awaiting remote status, preserve cache precedence, and use direct stored children only in this list path. Do not change `childView` or exact `/result`.
- [ ] Run `npm test -- tests/task-list-projection.test.ts tests/web-task-status.test.ts tests/team-sessions.test.ts tests/thread-paging.test.ts tests/orphan-mirrors.test.ts`. Confirm typecheck and review the code before committing.

### Task 2: Measure the actual scope

**Files:** `scripts/perf-lists.ts`, `scripts/perf-query-recovery.ts`.

- [ ] Record serial before/after `node scripts/perf-lists.ts 200,2000 --http` with identical fixtures. Add a fixed, supplemental high-fan-out projection (per-parent cutoff and sibling assertions); collect returned rows and timings without treating warm output as p99. If measuring RSS, report process peak including setup unless a separate process isolates the query.
- [ ] Record warm assignment hit/miss at two deterministic JSONL sizes using `Store.getOrderAssignment`; verify exact hit and no false hit. For restart observation use a scratch Root and fake worker over real HTTP/WS. Record listen-log, `runDaemon` return, first health and first correct Order result; label projection catch-up and readiness guarantee as unmeasured. Use script-only scratch state and loopback bindings.
- [ ] Run the two commands without concurrent workload, keep scope and results in the roadmap/handoff. Run release/merge gates once all Round 69 changes are ready.
