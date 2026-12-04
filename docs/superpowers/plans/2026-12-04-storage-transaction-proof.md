# Cafe Storage Transaction Proof Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Verify that a process interruption cannot expose a partial SQLite commit of one synthetic assignment event, its projection, and its outbox entry.

**Architecture:** A parent launches and kills a local Node child at a named barrier, then reopens the same scratch WAL database and asserts exact contents. The script has no product imports or Cafe home argument.

**Tech Stack:** Node ≥22.19, `node:sqlite`, child IPC, `node:assert/strict`.

**Spec:** `docs/superpowers/specs/2026-12-04-cafe-core-architecture-design.md` (Round 65 scope).

## Global Constraints

- No product, wire, deployment or data changes. No network or model calls. No production Store import.
- Use scratch data and SQLite WAL with `synchronous=NORMAL`; this is not a power-loss test.

## Review Focus

- Unexpected child exit or hang must fail, never produce a pass. Bound barrier wait and reap the child before examining the DB.
- Interrupt before commit only once all three records are staged; interrupt after commit only while the connection is still live. Assert `SIGKILL` and no normal exit.
- A fresh connection after before-commit interruption must see zero rows in all three tables; after-commit must see exact rows.
- Replay checks exact singleton rows in both cases; rejects changed content under the same event identity.
- Rebuild the assignment projection without changing replayable events or pending outbox records.

---

### Task 1: Standalone transaction proof

**Files:** Create `scripts/storage-transaction-proof.mjs`.

**Interfaces:** `node scripts/storage-transaction-proof.mjs` emits one JSON verdict on success. Internal `writeAssignment(db, event, staged?)` validates exact event identity and inserts event, assignment and outbox in the same transaction. `rebuildAssignments(db)` replaces only assignment projection rows from events.

- [x] Write the parent assertions with a stub child that cannot signal `staged`/`committed`. Run the command and verify a nonzero exit without a success verdict.
- [x] Add the synthetic schema and transaction. Child sends `staged` only after the three inserts and waits if testing pre-commit; otherwise commits, sends `committed`, and waits. Parent kills that child, checks the signal, and reopens. Give each scenario a newly created scratch DB.
- [x] For each scenario assert the restart state, replay exact event twice, reject changed content, rebuild and verify exact rows. Run repeatedly; assert both phase names and `powerLoss: "not-tested"` in the single success verdict. Keep the proof out of release runtime imports.
- [x] Run negative and syntax checks and independently review the complete proof. Reopen after rebuild so an uncommitted projection cannot pass; bound the exit wait separately from the barrier wait. Negative controls cover early exit, an uncommitted rebuild, and a locally mutated verifier with its writer signal suppressed.
- [x] Stage the script, plan, spec and handoff together for commit after verification.
