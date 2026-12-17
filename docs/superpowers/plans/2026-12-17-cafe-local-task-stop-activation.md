# Local Task Stop Activation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make one authenticated stop request durably close admission and settle the execution of a managed local task. This plan is a continuation, not a claim the feature is implemented.

**Architecture:** A task is identified by the issuing Home and original Thread/Order pair. Store owns the atomic admission/stop/normal-completion decision. Runtime adapters provide evidence about an exact assignment, not a model session in the abstract. Keep the existing ordinary Order path, the legacy cancel, and the Thread read model.

**Tech Stack:** TypeScript, SQLite Store, CafeClient and runtime adapters, isolated daemon and installed package fixtures.

**Spec:** [Team task handoff and stop](../specs/2026-12-17-cafe-team-task-control-design.md), local portion of delivery steps 2 and 4; [Exact work admission](../specs/2026-12-17-cafe-work-admission-design.md) for retained lineage. Cross-Home transfer and #397 are separate activation plans.

## Global Constraints

No public activation before closing the complete local path including compatibility. The first cohort is one non-federated Home with a persisted identity and one proven managed headless adapter. A new run must not adopt arbitrary legacy links, and a role name or copied Thread is not authority. No Open Order hold while a front door works on another turn. No automatic retry of ambiguous execution. No extra ordinary Order commit or write. Any remote grant is outside this first local guarantee. Ignore display fallback when determining command authority. The first protected acceptance and incompatible writer floor commit together, even for a task that is never stopped.

## Review Focus

Stop during route await; a queued ACK that has not reached the runtime; previously permitted work plus daemon or runtime restart; old live daemon that does not respect a successor schema; a front door reply or zero open children while more work remains admissible.

### Task 0: Check the packaged predecessor boundary before adding product state

**Files:** `scripts/check-task-control-predecessor.mjs` (gate), `tests/schema-fence.test.ts` (existing in-process witness), `scripts/build-release.mjs` (build unchanged).

**Interface:** `node scripts/check-task-control-predecessor.mjs <unpacked-cafe-bin> <entry-sha256> <node-check-sha256> <cli-sha256>` runs only on its own scratch Homes for the predecessor generation with opening floor 12 and ceiling 13. It reports the actual bundle hash, the executable's supported schema, both refusal reasons, and the unchanged durable snapshots. This is an additive acceptance gate; it never edits a supplied Home.

- [x] Reference test: the actual packaged CLI opens a Home with an opaque synthetic acceptance marker at a readable floor, including after a real deferred-FK COMMIT failure attempting promotion. These are necessary positive controls, not a fix.
- [x] Wrong-hash negative control refuses before launch. The normal startup control requires a positive bound port and the launched child's PID; the refusal arm requires the exact schema error and no listener. It cannot treat a stale process, occupied port or lease as a schema refusal.
- [x] The same binary refuses after synthetic atomic promotion with the exact root marker, before any stop. The independent SQLite read sees the same marker and zero business events before and after refusal. Run both starting floors 12 and 13 without adding a collection marker. This does not implement managed task acceptance.
- [x] Built exact baseline `f8fd861` from `git archive`, with offline `npm ci`, `npm run release:build` and local `npm pack`. Archive SHA-256 `90e7fb5b6794b70b8d9be995426a16f9f01e1b93942b2bfa6251464d18aea9c1`; executable digests in probe argument order: `dc8598aebfc0b45458bdb1ad5e2271d3c2d01e98070b3f697c617a7dfa4e3c14`, `65bc93d9eed349498de5a5ba8978e5e9a499a3a83af9e657994f66a63a05496d`, `468c80a7c9b649f817fbf0eabd6c79c8b33e8208ee1fd404810c2dda3dd4b5ec`. The independently reviewed and hardened probe passed both arms with exact refusal `schema version 14, newer than this cafe (13)`. No new production floor or runtime compatibility claim.

### Task 0b: Qualify the actual managed execution boundary

Independent runtime review: the current SDK queue holds a `claimed` bit, and `order/receive` only acknowledges delivery. Pi marks dispatch after injection; cancellation can clear the only `current` reference before `agent_settled`. A child completion and other follow-up callbacks can trigger another run after the front door replied. Neither a group exit without containment nor a relay receipt proves settlement. The current isolated intake/process/dialog regression is a baseline only.

- [ ] With explicit approval for the installed Pi 1.7.0 release entry, reuse the isolated applied-resource harness for one serial headless slot with a persisted non-federated Home identity and loopback script provider. Pin the effective tools and extensions; no ambient MCP. Start with an exact nonce in the triggering input (not anywhere in history). Hold the provider until it sees cancellation/disconnect; do not kill the provider as a proxy for interruption. A paid model is not needed for this gate.
- [ ] At ACK, permit committed/reply withheld, injected/provider held, and terminal/receipt withheld, record the original pair, assignment and supervisor-verified process generation. Verify duplicate/lost responses cannot re-inject and a successor cannot consume old permission. Tie `agent_settled` or verified containment termination to that exact execution, preserving the binding past cancel. Account for delegation and other task-originated `triggerTurn` wakes: gate them on the same authority or exclude those paths explicitly. An unrelated ordinary Order must still work. If terminal/non-consumption cannot be proven for the selected runtime profile, keep activation disabled.
- [ ] After product acceptance is built, repeat the real predecessor package check against its actual first acceptance COMMIT and recheck old SDK delivery/queue recovery separately. Closing an Order or changing a roster slot cannot remove an unsettled permit; a different process claiming the same `agentId` never adopts it.

### Task 1: Select the durable commit seam with real fixtures

**Files to exercise:** `packages/daemon/src/daemon.ts`, `packages/daemon/src/store.ts`, `packages/daemon/src/order-dependencies.ts`, `tests/thread-delete.test.ts`, `tests/schema-fence.test.ts`, `tests/intake-recovery.test.ts`.

- [ ] Establish exact task/root and direct-parent identity for new managed local work. Before implementing a public flag, fixture the three origins: ordinary ask, managed delegation with same Home, and legacy or remote linked child. Only the managed local case acquires control facts in this cohort; ordinary outcomes and unmanaged order authority remain intact. Specify what existing runtime sessions must refuse during activation.
- [ ] Extend the real Store write test with the exact pair plus issuer, direct parent and bounded active/authority references. Re-read after close, newer parent turn and old body retention, and fail an actual COMMIT. No acknowledged linked fact on rollback. Measure baseline and candidate using the same transaction grouping and preload size (ordinary and linked, width and depth separately). Compare cold start, heap and WAL; no added ordinary commits or writes.
- [ ] Define one Store operation for each actual durable decision, not a separate precheck plus write. Acceptance atomically raises the floor and inserts the first root, before any managed grant, and the same decision is consulted after the last await. Reject missing authority without inferring it from historical history. Test stop-intent and normal completion in both orders, including normal completion arriving while an earlier stop is still settling an assignment. Test stop-versus-linked-create in both commit orders. Completion requires an authenticated explicit conclusion on the original front-door assignment and resolved work, not zero count alone.

### Task 2: Fence the last start boundary and reconcile

**Files to exercise:** `packages/protocol/src/client.ts`, `packages/pi-extension/src/cafe.ts`, `packages/cli/src/{serve,bridge/barista,bridge/session-host}.ts`, `packages/daemon/src/daemon.ts`, `tests/intake-recovery.test.ts`, `tests/clarification-direct.test.ts`.

- [ ] Define an exact start operation bound to assignment and current verified runtime identity. Gate managed delivery and any queued recovery before old adapters can see the payload. A locally committed permit is distinct from the ACK and from the runtime's later indication that injection began. At the actual start boundary consume at most once; do not re-inject on a lost response or allow a successor to consume an unsettled permit. Keep terminal/non-consumption evidence independent of normal queue close/forget. Select a single headless adapter by installed exact-unit evidence; otherwise keep the cohort disabled.
- [ ] Detect or gate the locally unconfirmed seam between issuing the permit and starting execution. Hold a test at each of ACK, durable permit, handing off and actual runtime terminal. Crash the daemon after committing stop before effects, restart the original Home, and verify that denied starts do not escape, the previously permitted assignment is reconcilable (or remains unconfirmed), and unrelated tasks remain functional. The exact prior version must fail before opening this Home for writes; an ignored field or current-process simulation is not a predecessor gate.
- [ ] Verify closure for pending clarifications and any older same-ID execution path that could reopen work. Keep existing history query and late result attribution. No unsafe automatic retry or new answer-write route as part of local stop.

### Task 3: Activate only the proven cohort and show one state

**Files to exercise:** `packages/daemon/src/server.ts`, `packages/cli/src/groups/core.ts`, `packages/web/src/{outcome,store}.ts`, `packages/web/src/pages/Conversation.tsx`, `tests/cancel-cascade.test.ts`.

- [ ] Bind stop submission to the original requester capability or explicitly scoped local operator. Use exact task ID for idempotency and status re-read. Sequence acceptance before the CLI/Web says it was queued. Read a previously persisted operation on timeout/retry. Verify stale HTTP responses do not resurrect a task after a reconnect or another Thread turn.
- [ ] Use one product projection: stopping, stopped, normal terminal when it won, or unconfirmed with a specific next action only when human action is needed. Retain legacy exact cancel semantics when no managed task applies. Test re-opening the UI while the stop is in flight and after completion; verify no "stopped" display on response loss, simple daemon closure, silence, or an old replica.
- [ ] Run source-level tests and installed positive and negative runtime controls. If the compatibility/installed-execution gate cannot be run, do not raise the writer floor or advertise this capability. Request independent implementation review and run the full merge gate after the activation cohort is complete.
