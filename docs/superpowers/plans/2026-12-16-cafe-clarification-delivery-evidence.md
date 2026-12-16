# Missing Clarification Delivery Evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reproduce complete loss of one publication at the requester Home despite normal linked progress and show what the current known-ID catch-up can repair.

**Architecture:** Extend the real three-Host TLS fixture with an isolated absence of one Root relevance edge. Validate storage and causal progress instead of inferring coverage from a UI result or an append watermark.

**Tech Stack:** TypeScript, Vitest, real SQLite and TLS Daemons in disposable Homes.

**Spec:** [Clarification delivery](../specs/2026-12-16-cafe-clarification-delivery-design.md), revised after independent review; experimental gate only.

## Global Constraints

No product/schema/protocol change. No external or paid requests. Do not use answer submission, Root restart, or operator receipts to establish first absence. The fixture waits for actual commits and a normal second publication, not a sleep. A successful known-ID catch-up is not a remote acceptance mechanism.

## Review Focus

Root relevancy is cumulative; do not write the missed child again before testing absence. Keep existing TLS delivery and exact parent unchanged. Parent evidence must be present; both its Host name and opaque Host ID have to be absent from the missing child's relevance.

### Task 1: Show a remote question that cannot be discovered locally

**Files:** `tests/clarification-direct.test.ts`.

- [ ] Add a `missed-publication` arm to the existing fixture. Hold the Root's `threadHosts.parentHostOf` disabled from first submission through Root's committed question close; restore the callback in `finally`. Verify publisher and Root carry matching creation/close IDs and Root's relevance does not name the requester.
- [ ] Publish a normal second clarification with the same parent and verify it reaches the requester's durable Store without catch-up. The first question must still be absent from requester exact event and Thread reads. A known-ID browse may return the first question but must not materialize it.
- [ ] Explicitly invoke existing `catchUpClarification` with the known IDs and verify the missing publication now exists on the requester Home; no answer was written. Run `npm test -- tests/clarification-direct.test.ts` and the current isolated Store index probe.
