# Exact stop writer gate evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove the current predecessor admits an intent at its own schema, but cannot start a business writer after a synthetic above-ceiling promotion committed with that intent.

**Architecture:** Exercise the real leased daemon and `Store.durably` in scratch Homes. Use independent read-only SQLite reads to distinguish rollback, committed state and the collection-policy arm. Do not insert a production stop API or change schema constants.

**Tech Stack:** Node SQLite, TypeScript, Vitest.

**Spec:** [Writer gate for exact stop](../specs/2026-12-16-cafe-stop-writer-gate-design.md), independently reviewed before this plan.

## Global Constraints

No wire, startup target, release ceiling, feature flag or production Home change. No arbitrary SQL clients or old open connections are protected by a version check on Store open. A rejected predecessor may have initialized operational files. No power-loss or remote stop claim.

## Review Focus

Hint without writer fence; injected exception after both candidate writes; stale read snapshot; visibility immediately after promotion while the daemon is still running; old daemon refusing without appending; lease/PID release after error; collection record survives but is not introduced on the plain arm.

### Task 1: Make the writer-fence controls executable

**Files:** `tests/schema-fence.test.ts`.

- [x] Reuse `homeWithThread`, existing real collection carrier, and `runDaemon` with a private loopback port, explicit no-supervisor and discovery disabled. Run separate cases starting at 12 and at the real collection floor 13. Marker-only survives restart without rejection, demonstrating that a KV hint is not a fence.
- [x] Under the live daemon writer lease, use `store.durably` to write a new synthetic intent and `PRAGMA user_version = SCHEMA_VERSION + 1`; inject a rollback after both. An independent read-only observer sees the earlier floor and no new intent during the write or after the rollback. Cleanly restart the predecessor as a negative control before committing the same promotion.
- [x] Commit both writes under the same lease and verify independent readback while it is held; shut down the writer. A new daemon and a new `Store({ migrate: false })` both refuse the above-ceiling Home. Business events and collection evidence remain unchanged after attempted old startup; the PID is cleared and the actual sidecar lease can be reacquired.
- [x] Verify the checksum-matched historical ceiling-12 and ceiling-13 packages as *foreground refusal controls* with separate scratch Homes. Each rejects the atomically promoted synthetic floor 14, leaves the fixture intent and empty business journal unchanged, and releases its lease. This is not a next-writer package or native service proof.
- [x] Related end-state suites cover schema fence, daemon writer lease, and the separate native-fixture transport: 25 pass. `git diff --check` passes. No production floor or capability changed.
