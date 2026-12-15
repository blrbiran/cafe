# Deleted Parent Admission Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reject locally originated linked work on an exact parent covered by a local manual tombstone.

**Architecture:** Use the existing committed Store marker, not presence in a cache. An ordinary linked order is checked before its writes; a replacement checks again after its asynchronous route/preflight. Clarification answers require exact persisted publication and the original key for the local removal diagnostic.

**Tech Stack:** TypeScript, SQLite Store, isolated Vitest daemons.

**Spec:** [Fence new work on a manually deleted parent](../specs/2026-12-16-cafe-deleted-parent-admission-design.md).

## Global Constraints

No schema, wire, remote ingestion, retention, full lineage traversal or delete safety claim. No changes to ordinary unlinked writes or existing answer replay auth. Never run against a live Home.

## Review Focus

Warm and inherited parent bindings, exact later turn, wrong-key diagnostics, same-turn open group, and both commit orders of a held child replacement. A remote copy's presence or absence is not this Home’s marker.

### Task 1: Fence exact linked creation, replacement and answer

**Files:** `packages/daemon/src/{daemon,store}.ts`, `packages/pi-extension/src/cafe.ts`, `tests/{thread-delete,clarification-direct,escalate,pi-extension-delegation}.test.ts`.

**Interfaces:** Reuse `Store.manuallyDeletedOrder(threadId, orderId)`, `commitGroup()`, `SqlOrderFacts.clarificationQuestion(file, orderId)` and the owner credential digest. No new command or dependency.

- [x] Add isolated regressions: the exact committed marker is visible immediately after `deleteThread` beside an open group; a warm/inherited parent refuses fresh and follow-up work with `unknown_parent` and no new turn; a replacement held in a deterministic preflight gate leaves the old child current if deletion wins, and a previously committed replacement stays committed if it wins. Verify refusal doesn't emit `order.replaced` or cancel the old child. Use the existing remote-published question fixture to verify wrong key `not_owner`, exact authorized `clarification_expired`, and no new turn. Use the existing rebuilt marker and retention suites as controls.
- [x] Run `npm test -- tests/thread-delete.test.ts tests/clarification-direct.test.ts --maxWorkers 2`. Expected RED: local deletion can return before its marker, at least one guarded linked request currently proceeds, and a legitimate answer gets `not_owner`.
- [x] Make `deleteThread` complete any open group before reading eligibility and acknowledging deletion. Check actual resolved linkage in `createOrderInner` before linked mutations and immediately before replacement commit. Use a private exact `assertLinkedParentAvailable(parent, threadHint?)` helper and `unknown_parent`. In `answerClarification` if the exact local marker covers the parent, check the durable publication and matching owner key, return the stable expiry only to that owner, and do not enter existing answer creation or retry. Do not add new deleted-parent historical answer authorization.
- [x] Address independent review with failing controls: `linkedParent` must match the exact metadata pair before using cached authority; use the same unavailable-parent diagnostic on cold or warm lookup; make committed tombstones independent of mirror size I/O; preserve refusal through Pi/OMP rather than suggesting an unlinked retry.
- [x] Run the focused files again, then `npm test -- tests/log-tombstone-reason.test.ts tests/cancel-cascade.test.ts tests/escalate.test.ts tests/clarification-restart.test.ts tests/delegated-lineage-evidence.test.ts --maxWorkers 2` and `npm run typecheck`. Expected GREEN with prior contracts retained. Request independent code review and verify its fixes.
- [ ] Perform full merge verification before local integration.
