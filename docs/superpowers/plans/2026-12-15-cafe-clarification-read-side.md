# Clarification Read Side Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person can see an outstanding clarification in normal CLI reads, without reopening or editing the published Order.

**Architecture:** Render existing server-projected clarification state through one CLI presenter used by rows and detail; avoid per-row requests. Exact tombstone and durable stop/admission changes stay in the reviewed lifecycle design.

**Tech Stack:** TypeScript, Vitest, existing CLI/API.

**Spec:** [Stop one delegated task run](../specs/2026-12-15-cafe-delegated-stop-design.md#independent-review-disposition).

## Global Constraints

Keep JSON `status` and index/watch/retention semantics. Legacy one-turn clarification can have no projected state, but explicit `accepted` must win over `turns === 1`. A display hint is not an authorization grant. Do not present inbox selection changes without indexed, authorized requester proof.

## Review Focus

Legacy absent state; accepted answer with stale turn count; withdrawn versus offline; correct parent IDs; regular Thread and Notice behavior unchanged.

### Task 1: Clarification labels and reply command

**Files:** `packages/cli/src/thread-row.ts`, `packages/cli/src/groups/core.ts`, `tests/cli-thread-row.test.ts`, applicable CLI integration tests.

- [ ] Add red row/display assertions for awaiting (`needs your answer`), accepted even with `turns=1` (no answer hint), and `parent_cancelled` withdrawal; also pin the existing Notice and ordinary output. In isolated detail output assert the expected `cafe answer <parent> <child> '<answer>'` only when the exact child is pending.
- [ ] Run focused tests and verify missing labels/command are the failures.
- [ ] Define `clarificationLabel(meta)` and `clarificationAnswerHint(meta)` in `thread-row.ts`; default detail and `--children` consume them, list rows show the label. In `follow.ts`, respect an explicitly accepted projection with the existing fallback for legacy unknown state. Do not alter stored Order or wire state.
- [ ] Run row/follow/CLI/clarification tests and independently review. Exact tombstone orphan view and delete/admission proof remain explicit follow-up; do not imply this fixes #399/#401.
