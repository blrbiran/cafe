# K1b D Stage 1: Settled-Row Adjudication Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove in the isolated fixture that a request row settled `committed` at the append boundary stays adjudicable after later frames append a suffix, while a `reserved` row facing a suffix stays `unresolved`.

**Architecture:** The fixture child (`tests/fixtures/k1b-strict-witness-child.ts`) gains a `state` column advanced synchronously after `appendWitnessedFrame` returns `complete`. Lookup inspects the journal only for `reserved` rows; `committed`/`responded` rows are trusted after structural ID/witness checks. No production daemon change in this stage.

**Tech Stack:** TypeScript, node:sqlite, vitest process-group fixtures.

**Spec:** `docs/superpowers/specs/2026-12-06-k1b-d-real-entry-lookup-design.md` (Stage 1 of 验收).

## Global Constraints

Fixture-only: no `packages/` edits. Existing witness arms keep passing byte-for-byte. Read-only lookups never write DB or journal (existing digest assertions stay).

## Review Focus

- Suffix after the witnessed frame: committed row still returns exact IDs; reserved row returns unresolved.
- Wrong stored response IDs on a committed/responded row: unresolved, never fabricated.
- Reserved row with tampered witness scope: readBytes 0 (existing negative controls unchanged).

### Task 1: Suffix crash arm (RED)

**Files:** Modify `tests/k1b-strict-witness.test.ts`, `tests/fixtures/k1b-strict-witness-child.ts`.

- [ ] Add child step `complete-suffix`: run the existing `complete` write, then append one unrelated framed event after it (simulating `order.routed`). Add test arm asserting today's lookup of that state returns `unresolved` (documents the P0 finding).
- [ ] Run `npm test -- tests/k1b-strict-witness.test.ts`; the new arm passes as a *negative control* (expected unresolved today).

### Task 2: Settled-row trust (GREEN)

- [ ] Child: add `state TEXT` column (`reserved` default). After `appendWitnessedFrame` → `complete`, synchronously `UPDATE reservation SET state='committed'`; after persisting a valid response, `state='responded'`. Lookup: `reserved` → inspect journal (today's behavior); `committed` → structural check (witness IDs vs row IDs) then return `{state:"committed", threadId, orderId, eventId}` without reading the journal (readBytes 0); `responded` → existing response validation, no journal read.
- [ ] Flip the suffix arm expectation to `committed` with exact IDs and `readBytes: 0`; keep a `reserved-suffix` arm (write partial frame then suffix without settling) expecting `unresolved`.
- [ ] Run the full witness file plus `tests/request-lookup.test.ts` if present; all arms green, DB/journal digest assertions unchanged.
- [ ] Commit.
