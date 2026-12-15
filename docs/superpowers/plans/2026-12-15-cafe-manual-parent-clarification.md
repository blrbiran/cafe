# Manually Deleted Parent Clarification Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Tell people when an unanswered clarification has an affirmatively deleted parent.

**Architecture:** Project an expired reason from an exact local manual tombstone. Use the shared CLI/Web clarification presentation; leave the Order lifecycle and deletion/admission contracts unchanged.

**Tech Stack:** TypeScript, Vitest, existing tombstone cache, current ThreadMeta read projection.

**Spec:** [Stop one delegated task run, independent review](../specs/2026-12-15-cafe-delegated-stop-design.md#independent-review-disposition).

## Global Constraints

No schema or stored Order changes. Only `(parentThreadId, parentOrderId)` matches a manual marker. Existing accepted/recorded answers win. Retention and no local copy are not evidence of manual deletion. This delivers a read diagnostic, not protection against deletion or new work.

## Review Focus

A warm parent cache does not hide a manual tombstone. Same Thread with a different parent Order must not expire. Root-side and child-side reads need exact local evidence. Old endpoints still receive `state: expired`; current readers distinguish the reason.

### Task 1: Project and present the exact cause

**Files:** `packages/daemon/src/store.ts`, `packages/daemon/src/daemon.ts`, `packages/protocol/src/index.ts`, `packages/cli/src/thread-row.ts`, `packages/web/src/{outcome.ts,i18n.ts,store.ts}`, focused tests in `tests/{clarification-restart,cli-thread-row}.test.ts` and `tests/web-task-status.test.tsx`.

- [ ] Exercise a real isolated clarification after deleting its terminal exact parent while the original worker remains online. Assert `state: expired` and `expiredReason: parent_deleted` on normal detail and children. Add controls for a retention/absent parent, a different round of the same Thread, and a previously committed answer. Observe failure before changing source.
- [ ] Add `Store.manuallyDeletedOrder(threadId: string, orderId: string): boolean` next to `tombstoned`, using its existing map/Order set and sharing the predicate. In `clarificationState`, check after acceptance and before resolving a cached parent; report `parent_deleted` only for the precise parent identifiers. Carry the reason through UI projection merging. No network query or full scan.
- [ ] Add CLI and both Web language labels; an expired clarification stays non-answerable and reads as a parent record removed here. Test label and readback. Run focused tests including the existing manual/retention tombstone cases and request independent review before integration.
