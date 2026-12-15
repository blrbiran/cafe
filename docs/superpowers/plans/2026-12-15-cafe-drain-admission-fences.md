# Drain Admission Fences Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A daemon that reports drained does not enroll new Order callers, accept new clarifications, or redispatch failed clarification responses until admission resumes.

**Architecture:** Apply the same in-daemon admission predicate at the current fresh and replacement paths and the two distinct answer paths. During drain, resolve known human credentials without enrollment so authenticated idempotent readback still works. No new routes, on-disk records, or updater receipt behavior in this cut.

**Tech Stack:** TypeScript, the existing SQLite principal/Order authority, HTTP, Vitest.

**Spec:** [Bounded update drain](../specs/2026-12-15-cafe-bounded-update-drain-design.md#independent-review-disposition), cooperative fence requirement and Round 138 review. This is a single useful prerequisite to the same-attempt wire contract, not its release.

## Global Constraints

A failed write admission leaves the principal and Order facts untouched. Previously admitted terminal/result evidence and authenticated idempotent readback are not new work. No changes to manual drain's sticky hold or shutdown/install/rollback. No false claim that legacy update apply now has bound receipts.

## Review Focus

An authenticated unknown human whose request was not admitted; an authoritative already accepted response; a failed answer retry that looks like idempotence; a changing replacement after an awaited route. Malformed body validation retains precedence at HTTP ingress.

### Task 1: Seal synchronous Order admission while drained

**Files:** `packages/daemon/src/daemon.ts`, `tests/caller-identity.test.ts`, `tests/escalate.test.ts` (or an existing test with the actual failed clarification fixture).

**Interfaces:** Private `Daemon.assertOrderAdmission(): void` enforces the sticky drain and stopped flag. `resolveCallerPrincipal` optionally resolves without enrolling a human. The HTTP/RPC shapes and existing `daemon_draining` outcome stay unchanged. A successful replay uses read-only exact durable and idempotency facts.

- [x] Red: use HTTP drain and an isolated first-time human. A rejected create nonetheless enrolled a principal. Verify a known completed keyed request still returns its original IDs and a fresh key does not start work.
- [x] Red: post a valid fresh clarification answer after entering drain; expect `daemon_draining` and no accepted answer. Equal-text readback still succeeds. A failed committed answer cannot restart delivery while drained.
- [x] Reuse `assertOrderAdmission` in the fresh and replacement paths and before clarification creation/redispatch. Resolve existing human callers without enrollment during drain. Move cache pruning after lookup and the admission check so a rejected fresh request cannot evict an admitted result even at capacity.
- [x] Green: rerun caller identity and cross-Host clarification tests, including the review regression for a saturated cache. In the #403 review pass, parse fields before attempting cross-Host catch-up and preserve the existing HTTP field errors and legitimate answer readbacks.
- [x] Review and commit separately. Same-instance/same-attempt receipt, legacy offline proof, and abandoned session expiry are still open.
