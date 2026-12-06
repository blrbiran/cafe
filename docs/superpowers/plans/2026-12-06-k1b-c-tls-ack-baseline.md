# K1b C TLS ACK-Loss Baseline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Isolate what the current strict Root→child link actually does when its relay RPC response is lost, even though the worker already acknowledged the same assignment.

**Architecture:** Exercise the existing real authenticated TLS connection in scratch Homes. Suppress only the child uplink's success response carrying the exact assignment ID; do not prevent journaling, local Agent receipt, or subsequent notifications. Observe the existing negative outcome. Do not wire an outbox or claim restart acceptance.

**Tech Stack:** Vitest, existing `startDaemon` and `enrollTestChild` helpers, `CafeClient`, TLS WebSocket.

**Spec:** [C reviewed boundaries, E4 and §9](../specs/2026-12-06-k1b-c-root-child-tls-design.md).

## Global Constraints

Local temporary Homes, no release/production flag or schema change. Test only; no global `Peer` mock. Leave the original TLS success case intact.

## Review Focus

- Agent `order.acked` must precede failure, so the Agent ACK timer cannot explain the observed failure.
- Suppress exactly one matching success response on the authenticated child uplink, not all RPCs or the delivery itself.
- Verify exact durable recipient row, Agent receipt and journal event IDs independently from the transport observation.

### Task 1: Exercise the existing failure on real TLS

**Files:** Modify `tests/strict-assignment-relay.test.ts` only.

**Interfaces:** Observe internal `Peer.respond` on the already-authenticated `child.daemon.uplink`; use current `CafeClient` durable resume store and `Store` readbacks.

- [ ] Enroll child, register durable worker; control holds its final reply but performs receipt and Agent ACK. Suppress the relay success response only when it carries a witnessed assignment ID. Use `try/finally` to restore spy and stop heartbeat.
- [ ] Check response ID was suppressed, awaited worker ACK and observed owner journal ACK before failure; require relay timeout reason (not `no ack`) and same ID on source, recipient, and receipt. No new method or delivery behavior.
- [ ] Run `npm test -- tests/strict-assignment-relay.test.ts` and root typecheck. Record as a negative control, not C pass and not a process restart test.
