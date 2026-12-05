# Legacy Host Notification Gap Baseline Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Observe the Phase C missing-event boundary on real legacy Host links before selecting new wire or storage behavior.

**Architecture:** Run three scratch Hosts and a real SDK worker; pause one existing receive handler for `order.closed` after it is received, without changing the socket or its other traffic. Verify the missing ID against independent journal reads and a subsequent delivered control.

**Tech Stack:** Vitest, TypeScript, real loopback HTTP/WS/TLS and existing scratch enrollment helpers.

**Spec:** [Independently reviewed C prerequisite gate](../specs/2026-12-05-k1b-prerequisite-proof-design.md#独立审查后的-bd-实施门). The baseline does not implement the new outbox draft.

## Global Constraints

No production source, protocol, schema or real Home changes. Real frames on both transport modes; no external services. Match the exact Order/event and cause, not silence within a timeout.

## Review Focus

A healthy same-link close must land after the injected refusal before concluding the first terminal event stayed absent. Real relay proof and origin/recipient IDs must stay unchanged by the injection.

### Task 1: Pin the legacy gap

**Files:** `tests/host-notification-gap.test.ts`; reuse `startDaemon`, `startEnrolledChild`, `barista`, and `customer`.

- [ ] With fresh Root/owner/recipient, create actual targeted orders. Intercept the first `order.closed` on the tested receive path and throw `assignment_pending` after capturing the exact event and Peer. Run for plaintext and TLS, owner→Root and Root→recipient online; stop Root and run owner→recipient on the direct link.
- [ ] For each arm read source journal and exact recipient journal, verify a following unchanged order closes at the receiver, and verify the dropped ID never appeared before the control. Record whether old backfill could be triggered in that scenario; do not generalize absence into proof about all later reconnects.
- [ ] Run the characterization test and existing direct/Host relay suites; record current wire limitations. No production changes are part of this plan.
