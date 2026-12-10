# Cafe v20 A1 Single-Parent Task View Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Use the existing parent index and a limit rather than a window for one loose task parent.

**Architecture:** Select the query inside `ThreadRows.childrenForParents`, after its existing parent grouping. Reuse its row decode, grouping, and partial flag. The original window and exact branches remain in service.

**Tech Stack:** TypeScript, node:sqlite, Vitest.

**Spec:** [A1 single-parent task view](../specs/2026-12-10-cafe-v20-a1-task-child-evidence-design.md).

## Global Constraints

No schema, protocol, visible timing, or exact-result read change. Use on-disk `ThreadMeta` as before. Keep cutoff, partial flags, and original branches for other input shapes.

## Review Focus

- A same-time child must not move across the cutoff.
- Exact selectors may coexist or override loose selectors; they retain all matching rows.
- Negative and fractional limits use the old window predicate.
- A sibling lower priority optimization must not expand query count on multi-parent lists.
- No tests should claim endpoint compatibility solely from a Store query plan.

### Task 1: Select one bounded parent search

**Files:** `packages/daemon/src/store/threads.ts`, `tests/task-list-projection.test.ts`.

**Interface:** unchanged `childrenForParents(parents, { cap? })`; internal fast path has one deduplicated loose parent and a nonnegative safe integer cap.

- [ ] Add a test that compares repeated single-parent input with the window forced by a second, empty parent. Expected at cap 2: IDs `c`, `b`, partial true; at default, `c`, `b`, `a`, partial false; at 0 and -1: no rows, partial true; at 1.5: `c`, partial false. Measure the actual issued SQL to ensure the chosen single-parent query has a fixed `LIMIT` and no window. Verify it remains one query. Add/extend historical test with an open historical row older than the capped tail.
- [ ] Run `node scripts/test.mjs tests/task-list-projection.test.ts`: must fail on the before-code implementation's window selection while existing behavior stays green.
- [ ] Use the same tie-break order and one `WHERE parent_thread_id = ? ... LIMIT ?` statement for one loose parent. Share result grouping and `partial`; leave exact grouping, output and new branch guard per spec.
- [ ] Rerun task-list projection, exact results, `threads-parent`, clarification restart and Web task status tests, then `npm run typecheck`. Exercise `node scripts/a0-read-matrix.ts --sqlite-stats --clarification-index`, compare workload counts against the checked-in evidence and separately record the 200-parent controls.
- [ ] Request independent code review, show the staged diff and commit the verified slice with the spec and plan. Full test once in the combined integration gate.
