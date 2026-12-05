# Cafe Round 69 Event Preparation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Separate pure event admission and journal eligibility decisions from the legacy JSONL effects, and strengthen the baseline facts.

**Architecture:** Keep identity, dependency, close and tracking reads at their existing call sites. The pure policy receives only resolved facts. No candidate dispatch or transaction is activated.

**Tech Stack:** TypeScript, Vitest, real scratch JSONL, HTTP and WS.

**Spec:** [Round 69 event boundary](../specs/2026-12-04-event-commit-seam-design.md#round-69-的最小准备边界), independently reviewed.

## Global Constraints

- Preserve the legacy ordering, all permissions, IDs, timers and partial failure behavior. No new storage backend, configuration or table.
- `persist` means eligible for the old path. `live-only` means no journal append, not absence of SQLite activity changes. No atomicity claim.

## Review Focus

- Close gates an event before the additional tracking lookup. A replacement may supply exact earlier close evidence.
- Authenticated final acceptance at the close time with both defined Host IDs equal survives; late, anonymous or mismatched acceptance does not. Delayed delivery is separately gated by assignment evidence.
- A failed target suppresses only ACK/heartbeat/decline/failure in the active tracking path. Publication order and final acceptance's original tracking reference do not move.
- Missing proof heartbeat is neither staged nor published. A late heartbeat can regress publication without adding a journal line.
- A complete append before projection failure has a newline and exact persisted identity. Read both completed Orders and the cancellation after a final reopen.

### Task 1: Extract and verify the decision

**Files:** create `packages/daemon/src/event-preparation.ts`, `tests/event-preparation.test.ts`; modify `packages/daemon/src/daemon.ts`, `tests/host-event-auth.test.ts`, `tests/order-authority-baseline.test.ts`.

**Interfaces:** `allowsEventAfterClose(env: Pick<ThreadEnvelope, "event" | "at" | "eventHostId">, close: Pick<ThreadEnvelope, "at" | "eventHostId">, authenticatedReplay: boolean): boolean`. `prepareEventDisposition(event: ThreadEventBody, targetAlreadyFailed: boolean): "skip" | "live-only" | "persist"`.

- [ ] Write the pure policy table for close, defined matching Host at/before close, delayed delivery, and failed target with the permitted control events. Run `npm test -- tests/event-preparation.test.ts` and observe missing implementation.
- [ ] Add the functions and call them after existing fact reads in `recordEvent`; only replace conditionals and reuse the disposition for journaling. No effect runs inside either function.
- [ ] Extend the staged assignment auth regression with the missing-proof heartbeat negative control. Extend the existing live-heartbeat test if necessary to check activity and no journal. Strengthen append byte checks and the post-both-turns reopen baseline. Keep existing `intake-recovery` claim tests.
- [ ] Run typecheck plus `npm test -- tests/event-preparation.test.ts tests/host-event-auth.test.ts tests/order-authority-baseline.test.ts tests/intake-recovery.test.ts tests/followup-recovery.test.ts tests/tls-child.test.ts tests/team-security.test.ts tests/heartbeat.test.ts`; independently review and show the diff before commit.
- [ ] Task 1 of #321 remains incomplete until a locator-free command change set, transaction-time checks, exclusive scratch adapter, durable command result and effective pre/post-commit fault gates exist. Do not start candidate Task 2 in this batch.
