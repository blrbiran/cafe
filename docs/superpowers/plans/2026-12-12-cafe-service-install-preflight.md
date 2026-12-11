# Service Install Preflight Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Refuse install previews when the existing native job is foreign or cannot be verified.

**Architecture:** Share classification between the preview and the existing job-locked install. A preview reads the disk definition and manager without opening a job lock; install still repeats the live check under that lock.

**Tech Stack:** TypeScript, Vitest, launchd/systemd adapters.

**Spec:** [Service install preflight and failure recovery](../../specs/cafe-service-install-recovery.md) — preview slice only.

## Global constraints

Do not mutate the Home, job, or lock file on preview. Preserve real install behavior, including refusal of an unrelated answering daemon. No Root-mode rollback until a separate plan can prove native stop and config recovery.

## Review focus

Missing, owned, foreign, and unreadable jobs; no lock or definition created by a preview; existing install still refuses before shutdown/config changes. Never query a real account manager in a test.

- [x] Add assertions to `tests/service.test.ts` for `assertServiceInstallable(f, opts)`: absent/owned allowed, foreign/unknown throw a coded diagnostic, absent preview creates no lock directory, installed definition unchanged. Run this against baseline behavior and observe failure.
- [x] In `packages/cli/src/service.ts` implement the synchronous read-only `assertServiceInstallable(f: ServiceFile, opts?: ServiceJobOptions): void` from `observeServiceJob`; both it and `installManagedService` use the same pure observation check. Discard the unverified Root-undo experiment.
- [x] In `packages/cli/src/groups/daemon.ts` call the preview check and the existing read-only daemon ownership probe before emitting the current preview. Retain real install and successful output semantics.
- [x] Run `vitest run --maxWorkers=2 tests/service.test.ts tests/service-job.test.ts tests/update.test.ts tests/daemon-ownership.test.ts`; run typecheck and independent review. Show the staged diff before committing this slice.
