# Clarification exact evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Distinguish both missing exact publication envelopes from an incomplete or overwritten Thread projection.

**Architecture:** The existing three-Host TLS fixture injects one Root relevance omission. Verify exact committed envelopes through a separate read-only connection before/after browsing and catch-up, and after reopening that connection. The fixture does not prove process recovery.

**Tech Stack:** Vitest, Node SQLite, scratch Cafe Daemons.

**Spec:** [Durable clarification acceptance](../specs/2026-12-17-cafe-clarification-acceptance-design.md), independently reviewed. This plan covers its first evidence gate only.

## Global Constraints

No product changes, schemas, new network capabilities or external data. A browse result is not destination acceptance. No assertions on sleeps or log cursors.

## Review Focus

Both publication and close must be missing. A normal later publication proves the route progressed; the separate Store connection proves visibility after COMMIT. Positive recovery matches exact envelopes, not a newly synthesized event. No statement of production loss rate or global coverage.

### Task 1: Pin the two-envelope witness

**Files:** `tests/clarification-direct.test.ts`.

- [ ] In `missed-publication`, hold the source/root exact event IDs. Query `(event_id, thread_id, order_id)` via a fresh `DatabaseSync` read-only connection on the original Customer's disposable DB. Assert both missing after the second publication and after known-ID browse, then both visible after `catchUpClarification`. Assert the subsequent normal publication is durably present as a positive control.
- [ ] Run `CAFE_TEST_RERUN=0 npm test -- tests/clarification-direct.test.ts` and `node scripts/check-clarification-inbox-index.ts`. This is a characterization test for an existing failure mode, not a claim of red-to-green product behavior.
- [ ] Independently review the fixture, inspect its diff and commit with the design and plan. Leave late evidence, real destination receipts, old writer verification, inbox writes and offline answer activation open.
