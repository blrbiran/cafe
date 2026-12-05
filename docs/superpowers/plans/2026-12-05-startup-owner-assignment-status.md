# Startup Owner Assignment Status Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Through a real Host link, distinguish a recovering owner from an inactive assignment while preserving an available Root relay route.

**Architecture:** `answerAssignmentStatus` validates the request shape and derives the target from the existing bound peer. The recovery flag only changes the branch that evaluates this Host's own tracking. Forwarding to another owner stays available during startup.

**Tech Stack:** TypeScript, Vitest, real loopback daemon Host links.

**Spec:** [Startup receipt recovery, Host owner boundary](../specs/2026-12-05-startup-receipt-recovery-design.md#选择和边界)

## Global Constraints

Use existing `assignment_pending`. Preserve Host scope, plaintext and TLS bindings, valid optional deadline semantics, and compatibility relay behavior. No new protocol capability or retry mechanism.

## Review Focus

- An absent or mismatched ID cannot grant active status during recovery.
- A recovering Root that is the owner does not return inactive before rebuilding tracking.
- A recovering Root still proxies a known external owner, even though it cannot evaluate local tracking.
- Once recovery finishes, the valid local assignment is active and an incorrect assignment ID still returns inactive.

### Task 1: Protect the owner's status query and preserve Root forwarding

**Files:** `tests/order-recovery-readiness.test.ts`, `packages/daemon/src/daemon.ts` (`answerAssignmentStatus`).

- [ ] **Write RED test** `defers status for a recovering owner but forwards another Host's status`. Start a Root and one child in isolated homes. Issue a Root-owned Order to a child Barista and a child-owned Order to a local Barista, both ACKed and held open. Obtain each assignment and assert the Root has mirrored the child-owned creation. Restart the Root on the same home/port with a held `startupWindow`; let the real child uplink reconnect. From the uplink call `Methods.assignmentStatus` for each exact tuple and a malformed input. Expect remote-owner `{ active: true }`, malformed `{ active: false }`, and Root-owner rejection with `code: 'assignment_pending'`. Resume startup and expect Root-owner `{ active: true }` and a bogus assignment ID inactive. Same client must retain the real route.
- [ ] **Run RED** `npm test -- tests/order-recovery-readiness.test.ts -t 'defers status'`. Expect valid Root-owner status to incorrectly be inactive. Verify the remote owner result is already active on the baseline.
- [ ] **Implement** in `answerAssignmentStatus(peer, p): Promise<{ active: boolean }>`: require nonempty string Thread, Order and assignment IDs, and an optional finite numeric deadline. Keep actual-uplink-only target override, using the existing TLS Host ID or plaintext binding everywhere else. Move the basic target shape check before `findParentOrder`. With exact Order evidence, only the `order.from.host === this.host` branch returns `assignment_pending` during local `recoveringOrders`. Continue using `assignmentIsActive` after recovery and forwarding to another owner as before.
- [ ] **Run GREEN** `npm test -- tests/order-recovery-readiness.test.ts tests/host-assignment-relay.test.ts tests/tls-child.test.ts tests/direct-links.test.ts`; run root typecheck, full tests and independent code review.
- [ ] **Commit** reviewed Host status work on the round branch, with configured attribution.

**Review refinement:** Use a third Host to prove first delivery through the recovering Root and verify that its request cannot override the target binding. Resume the actual durable SDK on the original child, verify the pending receipt and retained queue while blocked, then verify one execution and final response after recovery. The status-only RED on the original daemon returned inactive; the remote owner positive control was already active.
