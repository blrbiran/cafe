# Exact Cancellation Ownership Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cancel an open Order on its accepting Host and prevent predecessor tracking cleanup from removing an active retry.

**Architecture:** The active exact tracker controls the local decision; the existing current Order projection and retained creation are evidence for a remote diagnostic only. A terminal cleanup is conditional on tracker identity. Both changes leave storage and protocol shapes unchanged.

**Tech Stack:** TypeScript, Vitest, real isolated TLS Cafe daemons, SQLite.

**Spec:** [Exact run identity, first delivery](../specs/2026-12-16-cafe-run-identity-design.md), revised after independent review. This plan deliberately excludes activation, new attempt IDs, and new writer floors.

## Global Constraints

Preserve operator, original Customer connection, registered creator and connector authorization. Match both IDs and the current turn. A remote hint does not establish runtime state or authority. Keep mixed-version projection compatibility, no protocol/schema or new writes. Do not claim durable cancellation on legacy reopened attempts.

## Review Focus

Different question publisher and answer owner; stale or wrong exact ID; caller confusing a parent owner key with a local operator key; a delayed predecessor cleanup after the same-ID tracking object has been replaced; existing legacy first-turn mirror without an `orderHost` field.

### Task 1: Pin owner to exact active Order

**Files:** `packages/daemon/src/daemon.ts` (`cancel`), `tests/clarification-direct.test.ts`, `tests/cancel-mirror.test.ts`.

- [ ] Extend the TLS test with a first-answer `cancel` case. Hold the worker after ACK and wait for the publisher to observe the open answer. Assert the other wrong Order/Thread ID is not treated as that remote Order; the publisher's exact copy points to the accepting Host and includes `--order`; the parent human key is refused; the local operator returns 200, and a fresh read of committed Store events observes cancellation and a cancelled close for this exact Order.
- [ ] Run `npm test -- tests/clarification-direct.test.ts tests/cancel-mirror.test.ts` and identify the pre-fix failures, not just the exit code.
- [ ] In `Daemon.cancel` require that both requested IDs match before choosing either the tracked order's owner or the current exact row's owner. Use exact current `orderHost` then retained creation then first-turn-only fallback for legacy remote diagnostic. Leave local mutating eligibility and caller authorization unchanged. Use fully specified dual IDs in the remote suggestion.
- [ ] Re-run the focused files and `tests/cancel-cascade.test.ts` and confirm the original mirror diagnostic and authorization still hold.

### Task 2: Guard delayed tracker cleanup

**Files:** `packages/daemon/src/daemon.ts` (`finishTracking`), `tests/clarification-direct.test.ts`.

- [ ] In the `revived` test, capture the actual predecessor's terminal eviction callback and fire it once after the replacement is installed (an intercepted timer, no wall-clock sleep). Assert via an exact open/close read that the live replacement survives.
- [ ] Run `npm test -- tests/clarification-direct.test.ts`; prove the old callback removes the replacement.
- [ ] In `finishTracking(t, status)`, delete only if `this.tracking.get(t.order.orderId) === t` at callback time. No new timer or polling.
- [ ] Verify direct cancel rejects a still-live legacy answer with an older close as `cancellation_unverified`, rather than transitioning tracking without durable evidence. Test this on the accepting Host immediately after proving the replacement is live.
- [ ] Re-run focused tests, typecheck and `git diff --check`. Conduct independent code review and the round merge gate before claiming delivery.
