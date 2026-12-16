# Local Exact Stop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the original requester stop one delegated run after the front door has replied, safely through process restart.

**Architecture:** A keyed, durable intent is the writer's admission fence. The exact order creation identifies request authority and ancestry; existing committed termination events and runtime acknowledgements express separate results. Reconciliation does not gate the intent's effectiveness.

**Tech Stack:** Cafe Store, Node SQLite, Vitest, real scratch daemon and predecessor packages.

**Spec:** [Task control facts](../specs/2026-12-16-cafe-task-control-facts-design.md), [writer gate](../specs/2026-12-16-cafe-stop-writer-gate-design.md). Independent review identified the revived-answer close, earliest startup and durable claim edges.

## Global Constraints

Use exact Thread/Order pairs plus validated source and original owner. Keep schema 12 as the default opening target and collection floor 13 independent. Do not raise the supported writer ceiling without working stop admission and recovery. No claim of power-loss durability or cross-Host termination. Retention and incomplete legacy ancestry are explicit boundaries.

## Review Focus

A same-ID revived answer still has an earlier failed close. StartServer runs before recovery. A durable recipient claim bypasses dispatch. Ordinary creation can commit before an asynchronous route returns. Top-level subsequent turns and legacy provenance-only orders remain independent.

### Task 1: Demonstrate one locally enforceable fence

- [ ] In `tests/clarification-direct.test.ts` and recovery fixtures, pause a revived answer after it is redispatched. A disposable TLS probe found that the local operator currently gets `owned_elsewhere` on the answer's accepting Host: `cancel` checks the Thread's original sender, while the current answer has a different owner. First pin ownership from the exact creation. Then verify whether a cancellation against the active attempt creates exact observable evidence despite an earlier terminal event. Preserve prior acceptance, direct delivery and failed-answer retry behavior. Review a durable attempt representation or hold uncertain legacy reopenings without a completed cancellation receipt before proceeding to activation.
- [ ] Define a single predicate that evaluates committed exact intent and bounded ancestry, using `Store.dependencyCreation` with an exact expected origin and returning stopped, eligible or unverifiable. Run a scratch test table with warm cache, mismatched history, missing middle, old ancestors and later independent Order. No scan of global tracking per check; unlinked Orders have no indexed lookups.
- [ ] Verify before activation that admission checks include child creation/replacement, accepted idempotent reads versus answer retry, late route returns, `dispatch`, `canDeliverLocal`, `assignmentIsActive`, deferred recipient continuation, and recovery before `startServer` onward. Pause business routes and durable claims across the commit. A rejected branch creates no assignment; if its Order was already committed, close or expose the actual recorded disposition.

### Task 2: Activate, reconcile and prove

- [ ] Commit a new exact-order stop marker and distinct higher floor in one transaction through the held writer lease. Authorize with original human capability or deliberate local operator; neither display name nor Thread alone is authority. Retain a committed marker across process restart. Repeated stop requests authenticate and read back the same decision.
- [ ] Reconcile local active descendants and clarification retries, including old middle turns, using one bounded scan/inverse ancestry and existing open recovery pages. Confirm cancellation only from committed events and runtime interruption only from the matching runtime. Missing evidence or remote owner remains unconfirmed.
- [ ] Expose exact CLI/HTTP stop and status without rewriting the front door result. Run a forced process exit after intent commit, a fresh restart before any dispatch, schema 12/13 controls, and historical predecessor binaries. Run related checks, full merge gate and store write-page comparison. Review remote owner negotiation independently before adding remote mutation.
