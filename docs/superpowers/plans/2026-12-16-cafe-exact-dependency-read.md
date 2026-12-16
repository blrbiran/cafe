# Exact dependency evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Verify a bounded retained-local dependency read on the real Store without new indexes.

**Architecture:** Test the strict successor and split sibling seeks against the real schema. Verify creation by bounded range extraction before filtering, and prove why same-connection uncommitted reads must not participate in the decision. Leave production readers and authority unchanged.

**Tech Stack:** Node SQLite, TypeScript and Vitest.

**Spec:** [Exact dependency evidence for task control](../specs/2026-12-16-cafe-exact-dependency-read-design.md).

## Global Constraints

No production API, schema, retention or write path change. Cursor stays local to an observation, no wire/durable rowid. Exhaustion is retained local evidence only.

## Review Focus

Tied timestamps; rowid beyond JS exact number range; missing cursor row; colliding Order IDs; a write group not yet committed; no claim of absence through a retention gap.

### Task 1: Bound evidence reads without a schema change

**Files:** `tests/delegated-lineage-evidence.test.ts`.

- [x] Extend the existing seek fixture on the unmodified schema: 2,048 tied siblings, 8,192 unrelated rows and one older row. Verify first and full continuation pages, then resume at the last two tied siblings: two tied plus one older, three row visits with two seeks, no temp sort. Round-trip adjacent rowids above `Number.MAX_SAFE_INTEGER` as BigInt, using the returned row key as the next cursor. Remove the cursor row and repeat the read unchanged; this proves strict boundary semantics, not permission to use a rowid across snapshots.
- [x] Extend the exact creation proof: use `(order_id, type, seq)` for a capped indexed range (four rows and one lookahead per creation type) and validate selected envelopes outside that SQL. A wrong-Thread replacement with higher sequence but the same parent and source precedes the correct candidate. Higher-sequence collisions beyond the budget result in incomplete evidence, not missing or verified. Keep the existing retained-old-turn/retention cases.
- [x] Compare the Store connection and a read-only connection while a scratch group has inserted a child but not committed. Only the read-only connection omits it. It keeps the prior view after commit until the pinned read transaction ends.
- [x] Run `npm test -- tests/delegated-lineage-evidence.test.ts` and `git diff --check`; five isolated tests pass. No product query or DDL was installed.
