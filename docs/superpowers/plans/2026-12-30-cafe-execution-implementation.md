# Cafe Execution and Delivery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep a Pi worker's queue moving and submit only output that still belongs to a valid execution or delivery basis.

**Architecture:** The issuing daemon decides Order facts, the recipient daemon delivers exact withdrawal and resends it on managed reconnect, the extension owns its run and serialized dispatch. Automatic delivery uses conditional proof at the original Order writer; explicit report remains available.

**Tech Stack:** TypeScript, Pi/OMP extension adapters, existing daemon RPC and SQLite, Vitest and local scripted Pi.

**Spec:** `docs/superpowers/specs/2026-12-30-cafe-execution-and-delivery-design.md` (independent review incorporated).

## Global Constraints

No real Home mutations, no real credentials in fixtures, no history release of unpublished tester evidence. Use existing reason/event/status semantics. No extra normal-path process polling. Keep current explicit reporting, Notice delay and queue policy.

## Review Focus

Delayed notices; no-start slot refusals; close arriving between start and consumption; disconnected expiry; live results from a different parent; unseen child results; no false success after cancellation or unconfirmed process cleanup.

### Task 1: Keep the serial Pi consumer progressing

**Files:** `packages/pi-extension/src/cafe.ts`, `tests/pi-extension-queue.test.ts`.

- [ ] Add a real-daemon test with the first Order occupying the slot, an explicitly expiring ordinary Order at the front, and a valid one behind. Assert exact failed close, valid next starts without a fresh delivery, absent expired injection. Exercise the missed-close backstop too.
- [ ] Verify the test fails on baseline and any spy drops only the recipient's selected close.
- [ ] Centralize exact queue removal and heartbeat stop; guard against putting an already closed held entry back. Keep delayed Notice and grace behavior. Make the consumer own its next iteration on confirmed rejection instead of unreachable restart code.
- [ ] Run `vitest run tests/pi-extension-queue.test.ts tests/pi-extension-restart.test.ts tests/order-started.test.ts`; review and commit slice.

### Task 2: End the exact started managed run on a fixed deadline

**Files:** `packages/protocol/src/{index,client}.ts`, `packages/daemon/src/{daemon,order-facts}.ts`, `packages/pi-extension/src/{cafe,reap}.ts`, `tests/pi-extension-deadline.test.ts`.

- [ ] Assert deadline-triggered abort for a matching headless managed run, no abort for wake, no next admission while settling, missed notification caught on a new connection. Record failures against current behavior.
- [ ] Define one `executionDeadlineEvent` check for owner fixed deadline events and one lightweight indexed lookup for reconnect. Add additive execution purpose to grants or an exact current execution notification tied to the accepted assignment; wake grants remain unaffected.
- [ ] Reuse the run interrupt and settlement path, keep drain frozen until scoped cleanup is confirmed. Do not introduce supervisor forced restart without reliable process ownership. Document and test the unconfirmed boundary, including cleanup errors and no settlement.
- [ ] Run related task-stop, queue, deadline and restart tests; run a real isolated Pi against scripted responses; review and commit.

### Task 3: Conditional original-Order delivery on a delegated wake

**Files:** `packages/daemon/src/{daemon.ts,domain/order-result.ts}`, `packages/protocol/src/{index,client}.ts`, `packages/pi-extension/src/cafe.ts`, `tests/pi-delivery-round200.test.ts` (or a purpose-named sibling).

- [ ] Write red tests: two leaves settle (one fails); a normal final at the last valid wake writes one report on the original; a tool-submitted report, in-run re-delegation, cancellation, and stale or incomplete basis cannot be overwritten.
- [ ] Use a small owner-side `resultBasis` interface for exact authorized report readiness. Its bounded snapshot includes child result evidence supplied to the model, not merely green statuses. Write the normal durable report only if the same basis is still current in the write handler.
- [ ] Carry that basis with the actual Pi wake and record only verified final text of that run; no ready basis means explicit reporting. Preserve #579 early per-piece wake and catch-up. A narrow local leaf path can ship without speculating about cross-Home log completeness; defer unsupported cases honestly.
- [ ] Run exact-result, CLI waiting, and extension tests; real isolated scripted-model smoke; review and commit.
