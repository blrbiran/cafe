# Manual Delete Dependencies Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Protect manual deletion when retained evidence links it to live work or an unanswered clarification.

**Architecture:** A bounded retained dependency reader walks existing indexes and verifies exact creations. The manual Store delete calls it at the start of the tombstone transaction; existing authority and file cleanup stay in place.

**Tech Stack:** TypeScript, Node SQLite and Vitest scratch Homes.

**Spec:** [Share exact dependency evidence for task control](../specs/2026-12-16-cafe-task-control-facts-design.md), independently reviewed. This plan implements the product-reader and positive delete slices. Stop activation has separate preconditions.

## Global Constraints

No schema, protocol or regular Order writes. No cross-Host safety claim. No cancellation or side effects on a refused deletion. Preserve retention and deleting set-aside copies. The traversal treats unavailable known evidence as incomplete and has a fixed work cap.

## Review Focus

A previous Thread turn may still have a live grandchild. Exact creation can collide on `order_id`. Unanswered temporary-offline questions and revived answers are still relevant. A parent with no committed child yet races linked preflight. An explicit set-aside operation retains its existing meaning.

### Task 1: Protect retained dependent work

**Files:** `packages/daemon/src/store/threads.ts`, `packages/daemon/src/{order-dependencies,store,daemon}.ts`, `tests/{delegated-lineage-evidence,thread-delete,clarification-direct,clarification-restart}.test.ts`.

- [ ] Write failing cases for a live child, an older-turn grandchild, and an offline unanswered clarification. Check exact IDs and original rows/tombstones after refusal. Keep existing forced-state tests testing older on-disk tombstones through the lower-level Store.
- [ ] Expose `ThreadRows.nextDependencyParentOrder` and `ThreadRows.dependencyChildren` for strict successor and indexed keyset pages. Add `Store.dependencyCreation` for a capped lookup of both event kinds. Validate exact pairs against the projected edge, keep the cursor inside one transaction, and return a live witness, retained-scan exhaustion, or incomplete. Use a cap for total candidate checks and reuse exact clarification acceptance evidence.
- [ ] Use the observation before the first mutation in `Store.deleteThreads`' manual transaction, invoked only by the explicit daemon guard. Keep temporary offline questions and reopened answers distinct from old failed closures and durable withdrawal. Keep existing post-delete fences. Verify no lost previous ordering-race coverage and no unbounded tied-page query.
- [ ] Run `npm test -- tests/thread-delete.test.ts tests/clarification-direct.test.ts tests/clarification-restart.test.ts tests/delegated-lineage-evidence.test.ts` and `npm run typecheck`. Review, then commit. Report local retained coverage precisely.
