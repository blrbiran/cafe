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

- [x] Red: prove bad PID/Home/incarnation, invalid operator and stale or concurrent grant do not change admission. Exercise an expired partially sent body, operator rotation during drain, manual route conflicts, duplicate stop, and a wrong stop receipt. A late begin must leave time to consume the receipt; the boundary case failed before reserving part of the fixed overhead for stop.
- [x] Implement the daemon-first exchange and use the existing admission predicate. Check monotonic deadlines after body parsing and at transitions. The prepare window is 2 s within 5 s fixed overhead; the reserved 3 s is independent of the requested drain wait and retries do not extend deadlines. The stop transition commits synchronously before scheduling termination. If the grant expires before stop, resume admission unless the manual hold was already in effect. CLI and capability advertising stay unchanged.
- [x] Verify with real disposable daemon subprocesses. A disconnected drain caller leaves the same PID running, admitted replies still arrive, and the hold expires. Wrong PID refuses stop; the matching receipt returns the same PID/incarnation before the subprocess exits. Source HTTP, legacy-route and admission controls pass. Packaged/native and lost-stop *client publication* proofs remain in Task 2.

### Task 2: Preflight legacy/offline state and wire guarded apply

**Files:** `packages/cli/src/update.ts`, the existing ownership/lease helpers, `tests/update.test.ts`, indexed native drill probe routing in `scripts/check-managed-collection.ts`.

**Interfaces:** Classify a predecessor as cooperating online, positively quiescent, or ambiguous. Use the authenticated `/api/maintenance/v1/instance` as the first authoritative online witness; an earlier Health sample cannot select an incarnation by PID/Home alone. Bind that witness through prepare, drain and stop. Only a validated same-attempt stop receipt and held writer lease, or affirmative quiescence under the writer lease, allow publication. Stack rooted at the bounded daemon exchange from Task 1. Existing candidate rollback remains distinct.

- [ ] Red: exercise swapped listeners before each request, invalid/oversize/truncated/redirected replies, lost drain reply, lost stop reply, incompatible online predecessor, free lease with an occupied/failing listener, and a writer starting between probe and fence. Assert no unguarded stop, no fabricated clean receipt, and unchanged pointer/backups on refusal.
- [ ] Wire capability preflight, bounded no-redirect receipt validation, exact stop witness and guarded quiescent path. Check configured local endpoint, PID marker and native job state for pending writers; a failed Health request is not an offline witness. Never treat an unobservable legacy install as safe to replace. Reuse the locked publication interval.
- [ ] Rebuild and exercise old/new packages separately. Preserve the native proxy's two legs by exact conveyed witness, not merely presence of PID/Home headers. Require native manager and writer/readback evidence before declaring supported managed online apply. Keep collection admission unchanged.
