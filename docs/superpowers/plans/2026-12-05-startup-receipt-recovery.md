# Startup Receipt Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Preserve a registered Agent's eligible durable assignment while a real listening daemon is still recovering Orders.

**Architecture:** The existing recipient handler recognizes temporary unavailability after exact assignment binding and before consulting Owner state. The SDK already retries `assignment_pending` without forgetting the assignment.

**Tech Stack:** TypeScript, Node 24, Vitest, real loopback HTTP/WS and managed Agent resume store.

**Spec:** [Startup receipt recovery](../specs/2026-12-05-startup-receipt-recovery-design.md)

## Global Constraints

Use the existing Order recovery flag and existing `assignment_pending` error. Keep exact assignment authorization, normal registration, terminal results and protocol shapes. Use an isolated same-home daemon, no live profile. Host `assignment/status` and first delivery relay are independent acceptance.

## Review Focus

- A valid Agent with a mismatched assignment/Order/Thread must still receive `active: false` during startup.
- An eligible durable queue must not lose its exact assignment or invoke the runtime while the daemon is behind the startup barrier.
- After the barrier, a retry on the same connection starts the original Order once and leaves one delivered and final event.
- Once the exact Order is closed, the receipt is inactive even on the resumed connection.

### Task 1: Protect recipient receipt during local daemon startup

**Files:** `tests/order-recovery-readiness.test.ts`, `packages/daemon/src/daemon.ts` (`acceptRecipientAssignment`).

- [ ] **Write the failing test** `keeps a durable receipt queued until the listening daemon finishes recovery`. Start a real Order with a non-team durable Agent using `managedAgentResumeStore` in the fixture home. ACK and deliberately leave unclaimed. Stop the first daemon, pause the second with `startupWindow`, bind the same port and reconnect the same Agent identity. Observe the SDK's actual `Peer.request(Methods.orderReceive)` promise at the client. Assert `assignment_pending`, unchanged exact queue metadata, no runtime callback; a mismatched tuple remains `{ active: false }`. Release the startup barrier and assert one callback for the original Order, one journal delivery and one final; the original tuple is inactive after close.
- [ ] **Run RED** `npm test -- tests/order-recovery-readiness.test.ts -t 'keeps a durable receipt'`. Expect the actual valid receipt to resolve inactive on the old daemon, with the test failing at the pending assertion.
- [ ] **Implement** in `acceptRecipientAssignment(peer, p): Promise<{ active: boolean }>`. Following the existing current Agent and exact `getRecipientAssignment` check, if `recoveringOrders` is true throw `RpcError("assignment_pending", ...)` before journal lookup, subscription, receipt or delivery mutations. Keep all other results.
- [ ] **Run GREEN** `npm test -- tests/order-recovery-readiness.test.ts tests/intake-recovery.test.ts tests/assignment-receipt-recovery.test.ts tests/direct-links.test.ts tests/tls-child.test.ts`; run `npm run typecheck`, request code review, and verify the full suite. Expect runtime execution exactly once and no new skips.
- [ ] **Commit** reviewed code, test and this slice's design/plan on the round branch, with the configured attribution. Record the Host status acceptance separately.
