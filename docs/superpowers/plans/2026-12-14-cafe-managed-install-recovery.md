# Managed Service Install Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Compensate a failed managed Linux install before candidate execution, without weakening the existing launchd path.

**Architecture:** Use one checked install sequence and file-image/lease critical section. Keep the manager commands and transition proofs in `service-job.ts` and preserve native enablement and activation behavior.

**Tech Stack:** TypeScript, Node filesystem and SQLite lease, systemd, launchd, Vitest.

**Spec:** [Managed service install recovery](../specs/2026-12-14-cafe-managed-install-recovery-design.md).

## Global Constraints

No normal observer relaxation, schema/protocol change, new journal, fake native certification or operation on existing jobs during acceptance. A possibly started candidate is never replaced by the old config/binary by compensation. No enable-state toggle on existing units. Hold the per-job lock throughout and the writer lease while changing checked file bytes, never during managed start.

## Review Focus

Queued activation with no PID; exact runtime enablement; reload error with old effective definition; post-start failure with possible durable writes; private preimage retention and restored manager/Health PID identity.

### Task 1: Implement and test checked install and recovery

**Files:** `packages/cli/src/service-job.ts` (Linux observation and bounded commands), `packages/cli/src/service.ts` (shared transaction coordination), `tests/service-install-linux.test.ts`, `tests/service.test.ts` and `tests/service-job.test.ts` (fixtures and readback).

**Interfaces:** Extend the locked service job with an install-only Linux observer for the expected file image and optionally a prior effective image. It returns loaded, exact unit-file state, confirmed running PID, and whether the unit is quiescent. Reuse `replaceFileImage`, the Home lease and the `InstallHooks.verifyRunning(expectedPid)` handshake. Ordinary `observeServiceJob` stays strict.

- [x] Add deterministic failure cases to the real `installManagedService` entry: fresh enable fails before or after enabling (expect exact config restored, definition absent, no pending job and no enable state); owned running/disabled old definition experiences failed reload (expect previous bytes, disabled job with matching Health, no enable call); start failure after a possible durable write (expect candidate intact and `service_install_recovery_required`); queued/no PID and changed-file negative controls (expect no unsafe mutation). Keep native launchd cases.
- [x] Run `CAFE_TEST_RERUN=0 npm test -- --maxWorkers=2 tests/service-install-linux.test.ts tests/service.test.ts tests/service-job.test.ts` and observe the new Linux assertions fail before production changes.
- [x] Add `Job` and exact enable-state readback to the install-only Linux path, separating command errors from observed state. General manager state behavior stays unchanged. Share the preflight, stop, writer-lease file mutations and error handling with launchd; Linux differs only in native quiescence, reload/enable/start and pre-start recovery. Use one restorative file-image routine. A returned error after attempted start never enters file compensation.
- [x] Rerun the above tests plus `tests/update.test.ts` and typecheck. Final full suite: 387 files, 2,506 passing, 2 skipped. Independent review found candidate activity and restored PID evidence gaps; both regressions were reproduced and fixed.
- [x] Reproduce the immediate update in an isolated native launchd job and verify the fix with the same trusted packages. It timed out after 5,003 ms before the change; the candidate started after 10,015 ms and matched the manager PID after the change. Both jobs were unloaded.
- [ ] Native Linux partial-install and interruption acceptance: needs an isolated standard systemd user bus. The available manager was inspected read-only.
