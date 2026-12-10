# Cafe v20 B1a Supervisor Store Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Use one business SQLite connection under the normal daemon writer lease.

**Architecture:** Inject the existing Store via `SupervisorOptions.store`; leave distinct Store ownership for direct Supervisor fixtures. Keep `runDaemon` cleanup order and `Store.durably` semantics. The independent review traced team removal and relocation; Supervisor writes can occur in an open group after its individual savepoints have released.

**Tech Stack:** TypeScript, Node 24/node:sqlite, Vitest.

**Spec:** [B1 writer entry](../specs/2026-12-11-cafe-v20-b1-writer-entry-design.md), B1a only.

## Global Constraints

Keep protocol 7 and schema 12. No change to Connector or updater, worker authorization, Store transaction or fail-stop policy, or service configuration.

## Review Focus

- Production startup must not open a separate business Store merely to restore Supervisor state.
- The shared lifecycle must allow a real restart with persisted Supervisor data intact.
- Supervisor durable writes at group depth zero may commit the group; no version may publish before COMMIT.
- Existing failed-start paths still close the lease.
- A packed CLI must resolve the same assembly, with no runtime or user-home side effects during verification.

### Task 1: Share one connection

**Files:** `packages/daemon/src/index.ts` and `tests/daemon-writer-lease.test.ts`.

**Interface:** pass `store: daemon.store` to existing `new Supervisor`.

- [ ] In a test with production Supervisor enabled, observe distinct `cafe.db` connections used during startup, excluding `daemon-lease.db`. Place a saved Barista spec targeting a deliberately absent directory in the scratch home. Expect Supervisor to attempt restoring it on start and preserve it in SQLite on restart; require one business connection per start and absence of an active PID marker upon stop.
- [ ] Run `node scripts/test.mjs tests/daemon-writer-lease.test.ts`: expected new test red with 2 business connections versus 1; existing tests pass.
- [ ] Inject the existing Store. Run the writer lease, state files, team sync and relocation, Supervisor, group commit and team safety tests. Expected green. Re-run typecheck.
- [ ] Build and extract a real candidate npm package in isolation, launch with the same safe fixture, confirm the same connection count and state across restart. Do not install a production service or use real models.
- [ ] Request independent code review, show staged diff, commit. Re-run the final integration suite.
