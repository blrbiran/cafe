# Home Mutation Lock Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serialize cooperating updater and Connector mutations, including process crashes during preparation.

**Architecture:** Reuse SQLite’s process-held sidecar lock. Run package preparation children in disposable directories, then publish from the lock holder.

**Tech Stack:** Node `node:sqlite`, TypeScript, Vitest, packed CLI.

**Spec:** [Home mutation lock](../specs/2026-12-11-cafe-v20-b1b-b2a-maintenance-lock-design.md)

## Global Constraints

Protocol 7, schema 12. B2 takeover and service manager changes are separate. Test with isolated Homes.

## Review Focus

Old marker is preserved. Probe children get a scratch Home. Existing Connector project inputs are preserved. A killed preparation parent cannot publish or revoke a principal. Detached daemon startup remains an independent lifecycle.

### Task 1: Lock the existing foreground entry points

- [x] Write cases in `tests/maintenance-lock.test.ts` for held lock contention, SIGKILL and same inode, aliases, and an independent Home. Add a contention case to `tests/update.test.ts` for direct apply/rollback calls, plus legacy marker preservation. Assert refusal precedes creation of `releases` or `connectors`.
- [x] Run `node scripts/test.mjs tests/maintenance-lock.test.ts tests/update.test.ts` and verify the exclusion cases fail on the old entry points.
- [x] Extract `acquireSidecarLock(home, name, description)` from `packages/daemon/src/writer-lease.ts`. `acquireMaintenanceLock(home)` in `packages/cli/src/maintenance-lock.ts` wraps it with one legacy check. Close in each caller’s `finally`. Keep daemon lease behavior and lock file name.
- [x] Wrap `applyUpdate`, `rollbackUpdate`, `installConnector` and `removeConnector` before the first target state read or mutation. Add process tests to the process group in `vitest.config.ts`.

### Task 2: Isolate child preparation

- [x] Add probes for update child Home and for blocking fake npm in `tests/update.test.ts` and `tests/connector.test.ts`. Before the blocked npm exits, kill its updater and assert target Connector data and principals are unchanged.
- [x] In `packages/cli/src/update.ts` use `mkdtempSync` under the OS temp directory for archive extraction and version/schema subprocess Homes. Publish files with the parent after children finish. Retargeting and launching remain the same.
- [x] In `packages/cli/src/connector.ts`, prepare the Discord runtime from a full project copy in a temporary directory only when automatic installation is needed. Keep its local npm config and lockfile. Run npm with the temporary cwd, prefix and `CAFE_HOME`, in local mode with scripts disabled. Copy back through the foreground install with the Home lock held. Keep the existing skip, preinstalled and failure paths.
- [x] Run the targeted update, Connector, daemon lease and service tests. Pack in isolation and verify `bin/cafe.js` contention and recovery in a temporary Home.
- [x] Request independent code review. Run typecheck, show the staged diff, and commit the verified slice.
