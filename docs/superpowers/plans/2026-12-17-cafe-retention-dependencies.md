# Keep live dependency evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prevent Cafe's prune from erasing a locally known ancestor needed by active work or an unanswered clarification.

**Architecture:** Compute stale candidates once, then intersect them with a single exact reverse-lineage pass over existing open/pending indexes. Keep known ancestors and waiting questions. Use the same selection for preview and actual prune, with actual selection and tombstones in one Store transaction.

**Tech Stack:** TypeScript, Cafe Store/SQLite, real scratch Daemon tests.

**Spec:** [Exact work admission and stop](../specs/2026-12-17-cafe-work-admission-design.md), independently reviewed. This is the prevention slice, not immutable attempt or stop activation.

## Global Constraints

No normal Order writes, new database/wire version, stop or cross-Host restoration. Retention protects positive facts already held. Keep original behavior for missing historical evidence and set-aside mirrors. Preserve retention's normal cleanup when the last active dependency settles.

## Review Focus

Old middle turn with live child; pending/settled clarification; stable cleanup and preview; local projection without in-memory tracker; linear visits when unrelated candidates grow; failed transaction or missing exact creation does not create proof.

### Task 1: Protect the retained path

**Files:** `tests/thread-delete.test.ts`, `tests/delegated-lineage-evidence.test.ts`, `packages/daemon/src/order-dependencies.ts`, `packages/daemon/src/store.ts`, `packages/daemon/src/daemon.ts`.

- [ ] Tests: real daemon root and completed middle (now on another turn) with open grandchild, plus unrelated finished Thread; preview and actual `prune(0)` only select unrelated Thread, root deletion returns `thread_has_dependents` with the grandchild ID, no manual tombstone. When the grandchild settles, the root/middle are prunable. Also exercise an unanswered clarification and ensure settled/broken cases keep no invented pins.
- [ ] Run the focused tests before implementation; expect old prune selects the parent/middle/pending question. Keep the already-deleted middle evidence test as a coverage negative control.
- [ ] Add `retainDependencyThreads(store, candidates, active): ThreadMeta[]` in `order-dependencies.ts`. Use exact creation and existing `pendingQuestion`, share the validated lineage read with the manual delete guard, memoizing parent lookup at least once per exact pair. Walk historical exact parent links within `MAX_ORDER_DEPTH`, preserve positive known ancestry if a later link is missing. Current open tracking protects itself and supplies exact pairs in addition to the existing Store open-page and pending indexes. No change to delete authority.
- [ ] Allow Store `deleteThreads` to select candidate rows by a synchronous closure invoked inside its transaction, keeping existing array callers. `Daemon.prune` uses the same selector for preview; actual prune flushes grouped writes and uses only the transaction's selected metadata for all reported counts and after-commit cleanup. Failed/aborted deletes must not clear derived state or add tombstones.
- [ ] Run `npm test -- tests/thread-delete.test.ts tests/delegated-lineage-evidence.test.ts tests/clarification-direct.test.ts tests/store.test.ts tests/log-tombstone-reason.test.ts`, typecheck, and the final merge gate. Check the scan is once per sweep and measure no ordinary hot-path writes. Obtain independent review and commit the verified slice with its design.
