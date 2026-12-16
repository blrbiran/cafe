# Preserve the predecessor on uncertain drain Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop the existing apply before any shutdown or release publication when the legacy drain cannot be interpreted as a successful response.

**Architecture:** Validate the existing legacy exchange as a compatibility guard, not authority. Reuse the bounded JSON reader and existing drain wait budget; preserve the current job/lease and recovery behavior for success. No v2 fallback or handoff activation.

**Tech Stack:** TypeScript, Node HTTP, Vitest, isolated Home and package fixtures.

**Spec:** [Verified Home writer handoff](../specs/2026-12-17-cafe-writer-handoff-design.md), including the independently reviewed legacy error containment subsection.

## Global Constraints

No native registration, new keys, package publication upon failed drain, code/header fallback or claim of verified quiescence. Existing affirmative offline controls and rollback remain unchanged.

## Review Focus

Valid-looking non-2xx, malformed/oversized data, unexpected redirects, disconnect, wrong count/list relationships, and a valid count larger than its distinct Thread list.

### Task 1: Test and gate the legacy drain result

**Files:** `tests/update.test.ts`, `packages/cli/src/update.ts`.

- [ ] Start a disposable predecessor HTTP fixture on the scratch configured port. Return each failed drain class and record whether shutdown was called. Seed current release, state bytes and a real scratch DB. On every failure assert `update_drain_unconfirmed`, zero shutdown, no backup, `current` and `update.json` unchanged, candidate version unmapped. Ensure cleanup does not count as a tested shutdown.
- [ ] Run `npm test -- tests/update.test.ts -t 'does not publish after a failed drain'` and observe the known current path reaches shutdown.
- [ ] In `applyStaged`, call the existing bounded `readSmallJson` on the POST with `redirect: "error"` and the existing timeout. Validate finite nonnegative `waitedMs`, safe nonnegative `openThreads`, distinct nonempty IDs, and compatible cardinality. Missing/unexpected response throws a stable generic reason with warning that the daemon may still be draining. Do not include untrusted body contents or continue to stop. Preserve zero and resumable success, existing offline behavior, and the writer lease check.
- [ ] Re-run focused characterization and `npm test -- tests/update.test.ts tests/update-maintenance.test.ts tests/update-maintenance-client.test.ts`. Verify unchanged schema/role paths, typecheck, independent source review and merge gate. Leave authenticated online/offline handoff and the separate native matrix open.
