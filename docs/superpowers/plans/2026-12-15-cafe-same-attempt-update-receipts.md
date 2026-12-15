# Same-attempt Update Receipts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove an online update can stop only the daemon incarnation that issued its own validated drain receipt.

**Architecture:** A separate local maintenance exchange validates a daemon-incarnation witness and operator, so a legacy handler can never interpret a guarded request as manual drain or shutdown. Drain and shutdown share an in-memory grant; artifact publication continues to use the existing Home writer lease. The daemon admission fence is already shared, including clarification creation/redelivery.

**Tech Stack:** TypeScript, Node HTTP, monotonic process clock, existing isolated subprocess and immutable update fixtures.

**Spec:** [Bounded update drain, independent review](../specs/2026-12-15-cafe-bounded-update-drain-design.md#round-138-independent-recheck).

## Global Constraints

No guarded mutation on capability/witness/auth mismatch, HTTP redirect, or ambiguous old predecessor. No shutdown on absent or invalid drain receipt. No pointer publication on a lost stop receipt. No durable writes solely for the cooperative grant. Preserve the manual hold and legacy routes outside an active session. Native launchd and systemd have separate acceptance gates.

## Review Focus

Process replacement after Health, including PID reuse; a delayed begin after grant expiry; loss of drain/stop receipts at opposite sides of commit; legacy clients with equal version but no capability; a live listener/job when Health fails.

### Task 1: Build daemon-first guarded exchange in isolation

**Files:** `packages/daemon/src/server.ts`, a focused `packages/daemon/src/api/update-maintenance.ts`, `packages/daemon/src/daemon.ts`, targeted HTTP/subprocess fixtures, protocol capability declaration.

**Interfaces:** Separate `prepare`, `drain`, `stop` under a versioned local maintenance endpoint; no fallback to `/api/drain` or `/api/shutdown` for that exchange. The preparation returns an opaque attempt grant, with daemon-generated incarnation, expected PID and Home. The short grant authorizes drain, not stop. Stop requires the separately issued completed receipt. Keep local operator auth and the ephemeral holder together in the implementation; no raw operator/receipt in logs. Use monotonic checks on every transition, not timer callbacks as authorization.

- [ ] Red: prove bad witness and stale/concurrent grant cause no admission change. Prove successful drain returns retryable IDs when the bounded wait expires, wrong receipt cannot stop, and the same instance consumes the correct receipt exactly once. Cover both orders of the expiry/stop race and old/manual routes attempting to act during ownership.
- [ ] Implement the daemon-first exchange and adapt the existing admission predicate. Check elapsed budget after body parsing and at transitions. The stop transition commits synchronously before scheduling termination. A hold that never enters stop must expire and leave the manual drain contract unchanged. Do not wire the CLI yet.
- [ ] Verify in a disposable real subprocess, including the actual terminated PID, client disappearance and event delivery to already admitted work. Existing manual clients must still work outside the cooperative session. Run CLI compatibility and the admission-fence tests before advertising the contract.

### Task 2: Preflight legacy/offline state and wire guarded apply

**Files:** `packages/cli/src/update.ts`, the existing ownership/lease helpers, `tests/update.test.ts`, indexed native drill probe routing in `scripts/check-managed-collection.ts`.

**Interfaces:** Classify a predecessor as cooperating online, positively quiescent, or ambiguous. Only a validated same-attempt stop receipt and held writer lease, or affirmative quiescence under the writer lease, allow publication. Stack rooted at the bounded daemon exchange from Task 1. Existing candidate rollback remains distinct.

- [ ] Red: exercise swapped listeners before each request, invalid/oversize/truncated/redirected replies, lost drain reply, lost stop reply, incompatible online predecessor, free lease with an occupied/failing listener, and a writer starting between probe and fence. Assert no unguarded stop, no fabricated clean receipt, and unchanged pointer/backups on refusal.
- [ ] Wire capability preflight, bounded no-redirect receipt validation, exact stop witness and guarded quiescent path. Check configured local endpoint, PID marker and native job state for pending writers; a failed Health request is not an offline witness. Never treat an unobservable legacy install as safe to replace. Reuse the locked publication interval.
- [ ] Rebuild and exercise old/new packages separately. Preserve the native proxy's two legs by exact conveyed witness, not merely presence of PID/Home headers. Require native manager and writer/readback evidence before declaring supported managed online apply. Keep collection admission unchanged.
