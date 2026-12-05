# Isolated K1b D Request Lookup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reopen a persisted request after a confirmed process interruption and adjudicate its original outcome without any writes.

**Architecture:** Extend B's isolated child and reuse its witness. The child stores the attempt scope and optional original response in scratch SQLite. A new process looks up the exact scope and input, then asks B to inspect the journal.

**Tech Stack:** TypeScript, Node SQLite, child-process IPC, Vitest.

**Spec:** [D request adjudication](../specs/2026-12-06-k1b-d-request-adjudication-design.md).

## Global Constraints

- Use only the test-created `cafe-k1b-strict-` directory. No daemon, Connector, config or production schema changes.
- A query opens SQLite read-only and has no write or creation operation. Unknown or expired facts never authorize a new Order.
- The source of commit evidence is the single LF-terminated creation frame from B. A process interruption does not establish persistence through device power loss.

## Review Focus

- The same key under a different principal kind or ID cannot read journal bytes or learn a location.
- Fingerprint includes effective defaults, exact text and attachment identity/order. A conflict returns before file inspection.
- A syntactically valid saved response for different IDs remains unresolved.
- A missing LF remains unresolved even though the frame parses as JSON. No query mutates journal or database bytes.
- Interruptions happen after explicit barriers. The read process must reopen the fixture, so an in-memory cache cannot satisfy the test.

## Task 1. Add request adjudication to the strict witness fixture

- [x] Extend `tests/k1b-strict-witness.test.ts` with a shared `runChild(dir, command, request?)` helper that checks the IPC barrier and `SIGKILL`. Test `reserved`, `partial`, `complete`, `responded`, and a mismatched saved response. Switch principal kind/ID, key and fingerprint. Check expiry and read budgets. Compare raw journal and DB bytes before and after querying.
- [x] Run `npm test -- tests/k1b-strict-witness.test.ts -t 'looks up the original witnessed request.*complete'`. Observed the expected fixture exit before the lookup barrier while the command was missing.
- [x] Extend `tests/fixtures/k1b-strict-witness-child.ts`. Store the optional request scope, versioned fingerprint and B witness in one reservation before writing. A fresh child handles `lookup` with read-only SQLite. Grant the original location only for a complete frame and accept a saved response only when it matches both IDs. Keep the existing B commands and checks.
- [x] Rerun the focused suite and root typecheck. Independent review tightened exact outcome assertions, the body-only change and the control that checks physical frame bytes in advance. The code path remains isolated.
