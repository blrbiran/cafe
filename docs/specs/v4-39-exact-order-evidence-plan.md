# Exact Order Evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep the status of an exact result and the parent of a late child conclusion attached to the Orders that produced them.

**Architecture:** Fix the two existing daemon projections in place. Keep wire shapes, access, and routing unchanged.

**Tech Stack:** TypeScript, Vitest, in-process scratch Roots.

**Spec:** [v4-39-exact-order-evidence.md](v4-39-exact-order-evidence.md), amended after independent spec review.

## Global Constraints

No new API field, permission, digest trigger, model call, or Web layout. Existing journals are not rewritten.

## Review Focus

- A missing selected creation is not proof of a no-answer result; a real failed result is.
- A replaced Order remains cancelled, and the new replacement is readable by its requester.
- A late child note updates Thread activity, not the newer turn's answer or status.
- An unrelated or unavailable parent is never inferred from the current turn.
- An unregistered or different asker gains no result access.

### Task 1: Agent exact result

**Files:** `packages/daemon/src/daemon.ts` (`order/result`, `orderResult`), `tests/result-closure.test.ts`.

- [ ] Create a registered asker with failed, successful follow-up and replaced Orders. Assert `{ status: "failed", replies: [], declines: [...] }`, `done` with the newer answer, `cancelled` for the replaced ID, and the replacement's own answer. Check another registered agent is refused. Simulate missing `readOrderEvents` evidence with cached identity and assert not-found.
- [ ] Run `npm test -- --maxWorkers=1 tests/result-closure.test.ts` and confirm the historical result test fails with `status: done`.
- [ ] In `Daemon.orderResult(threadId, orderId)`, populate the existing `order` field only from a matching creation or replacement creation in the selected journal. In the Agent `order/result` handler require that field in addition to the existing auth; use `result.status`, `result.replies` and `result.reports`. Preserve exact declines.
- [ ] Run `npm test -- --maxWorkers=1 tests/result-closure.test.ts tests/observer-read.test.ts` and confirm pass.

### Task 2: Parent Order of a late child close

**Files:** `packages/daemon/src/daemon.ts` (`noteChildClosed`), `tests/subthread-closed.test.ts`.

- [ ] Gate the child with a promise, close A, finish B in the same parent Thread, then release the child. Assert exactly one note with `orderId === A.orderId`, `event.childOrderId === child.orderId`, and unchanged B status/replies/Order ID. Include a negative resolution case for an exact missing or mismatched parent.
- [ ] Run `npm test -- --maxWorkers=1 tests/subthread-closed.test.ts` and confirm the late note names B on baseline.
- [ ] In `noteChildClosed(t, status)`, keep Thread-local ownership and clarification checks. Require both IDs, resolve and verify the exact parent Order also belongs to the named Thread and local Host, then use its ID in the envelope. Keep existing per-child-Thread dedupe.
- [ ] Run `npm test -- --maxWorkers=1 tests/subthread-closed.test.ts tests/escalate.test.ts tests/cross-turn-task-status.test.ts` and confirm pass.

### Integration

- [ ] Review the whole increment independently. Check the diff, commit the spec, plan, code and regressions together; run the round's release gate before local merge.
