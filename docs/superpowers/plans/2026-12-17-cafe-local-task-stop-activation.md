# Local Task Stop Activation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make one authenticated stop request durably close admission and settle the execution of a managed local task. This plan is a continuation, not a claim the feature is implemented.

**Architecture:** A task is identified by the issuing Home and original Thread/Order pair. Store owns the atomic admission/stop/normal-completion decision. Runtime adapters provide evidence about an exact assignment, not a model session in the abstract. Keep the existing ordinary Order path, the legacy cancel, and the Thread read model.

**Tech Stack:** TypeScript, SQLite Store, CafeClient and runtime adapters, isolated daemon and installed package fixtures.

**Spec:** [Team task handoff and stop](../specs/2026-12-17-cafe-team-task-control-design.md), local portion of delivery steps 2 and 4; [Exact work admission](../specs/2026-12-17-cafe-work-admission-design.md) for retained lineage. Cross-Home transfer and #397 are separate activation plans.

## Global Constraints

No public activation before closing the complete local path including compatibility. A new run must not adopt arbitrary legacy links, and a role name or copied Thread is not authority. No Open Order hold while a front door works on another turn. No automatic retry of ambiguous execution. No extra ordinary Order commit or write. Any remote grant is outside this first local guarantee. Ignore display fallback when determining command authority.

## Review Focus

Stop during route await; a queued ACK that has not reached the runtime; previously permitted work plus daemon or runtime restart; old live daemon that does not respect a successor schema; a front door reply or zero open children while more work remains admissible.

### Task 1: Select the durable commit seam with real fixtures

**Files to exercise:** `packages/daemon/src/daemon.ts`, `packages/daemon/src/store.ts`, `packages/daemon/src/order-dependencies.ts`, `tests/thread-delete.test.ts`, `tests/schema-fence.test.ts`, `tests/intake-recovery.test.ts`.

- [ ] Establish exact task/root and direct-parent identity for new managed local work. Before implementing a public flag, fixture the three origins: ordinary ask, managed delegation with same Home, and legacy or remote linked child. Only the managed local case acquires control facts in this cohort; ordinary outcomes and unmanaged order authority remain intact. Specify what existing runtime sessions must refuse during activation.
- [ ] Extend the real Store write test with the exact pair plus issuer, direct parent and bounded active/authority references. Re-read after close, newer parent turn and old body retention, and fail an actual COMMIT. No acknowledged linked fact on rollback. Measure baseline and candidate using the same transaction grouping and preload size (ordinary and linked, width and depth separately). Compare cold start, heap and WAL; no added ordinary commits or writes.
- [ ] Define one Store operation for each actual durable decision, not a separate precheck plus write. Application methods can preflight, then must re-enter the durable decision after the last await. Reject missing local authority without inferring it from historical history. Test simultaneous finish/stop, and stop-versus-linked-create in both commit orders. Completion requires the authenticated explicit task conclusion and resolved work, not zero count alone.

### Task 2: Fence the last start boundary and reconcile

**Files to exercise:** `packages/protocol/src/client.ts`, `packages/pi-extension/src/cafe.ts`, `packages/cli/src/{serve,bridge/barista,bridge/session-host}.ts`, `packages/daemon/src/daemon.ts`, `tests/intake-recovery.test.ts`, `tests/clarification-direct.test.ts`.

- [ ] Define an exact start operation bound to assignment and current verified runtime identity. A locally committed permit is distinct from the ACK and from the runtime's later indication that injection began. No model input or external process handoff when the permit was refused; no duplicate start when a good permit response is lost. If an adapter cannot provide the evidence, keep it out of the enabled cohort.
- [ ] Detect or gate the locally unconfirmed seam between issuing the permit and starting execution. Hold a test at each of ACK, durable permit, handing off and actual runtime terminal. Crash the daemon after committing stop before effects, restart the original Home, and verify that denied starts do not escape, the previously permitted assignment is reconcilable (or remains unconfirmed), and unrelated tasks remain functional. The exact prior version must fail before opening this Home for writes; an ignored field or current-process simulation is not a predecessor gate.
- [ ] Verify closure for pending clarifications and any older same-ID execution path that could reopen work. Keep existing history query and late result attribution. No unsafe automatic retry or new answer-write route as part of local stop.

### Task 3: Activate only the proven cohort and show one state

**Files to exercise:** `packages/daemon/src/server.ts`, `packages/cli/src/groups/core.ts`, `packages/web/src/{outcome,store}.ts`, `packages/web/src/pages/Conversation.tsx`, `tests/cancel-cascade.test.ts`.

- [ ] Bind stop submission to the original requester capability or explicitly scoped local operator. Use exact task ID for idempotency and status re-read. Sequence acceptance before the CLI/Web says it was queued. Read a previously persisted operation on timeout/retry. Verify stale HTTP responses do not resurrect a task after a reconnect or another Thread turn.
- [ ] Use one product projection: stopping, stopped, normal terminal when it won, or unconfirmed with a specific next action only when human action is needed. Retain legacy exact cancel semantics when no managed task applies. Test re-opening the UI while the stop is in flight and after completion; verify no "stopped" display on response loss, simple daemon closure, silence, or an old replica.
- [ ] Run source-level tests and installed positive and negative runtime controls. If the compatibility/installed-execution gate cannot be run, do not raise the writer floor or advertise this capability. Request independent implementation review and run the full merge gate after the activation cohort is complete.
