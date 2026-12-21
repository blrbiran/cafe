# Queued Daemon Stop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `daemon stop` remains effective when an automatic/native start has already been queued.

**Architecture:** The existing stop marker is durable admission state. A lifecycle coordinator writes or clears it, while the actual daemon checks it before admission and during startup; running shutdown still requires the existing guarded confirmation.

**Tech Stack:** TypeScript, native service manager, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-21-cafe-stop-queued-start-design.md`

## Global Constraints

Same Home only; do not change service definitions, shared protocol or business schema. An unattended start denied by saved stop intent exits cleanly, without removing the marker. Old executables that predate this fence do not implement it.

## Review Focus

Stop between spawn and writer claim; stop while startup has the lease but is not serving; stop while a trial is starting; explicit start of a previously stopped Home; installing a disabled service must not authorize running it accidentally.

### Task 1: Daemon and service admission

- [ ] Change `tests/daemon-writer-lease.test.ts` to verify real `daemon run` after CLI `daemon stop` exits 0 with no business database, retains exact marker and no listener, followed by explicit `daemon start` and `restart`. Add a deterministic startup/lease transition case. Separate the invalid-YAML lease test from the stop marker test. Run red before implementation.
- [ ] Add shared marker read/write/resume helpers (`packages/daemon/src/config.ts` or a small neighbor). Wire `packages/daemon/src/index.ts` with a distinct `DaemonStartStopped` error after writer acquisition and startup boundaries, plus stopped trial state/cleanup. Exit cleanly in `packages/cli/src/groups/daemon.ts` only for this outcome. Make `local-management.ts` record stop before waiting on an owned transitional instance, distinguish unknown ownership, and clear the marker for an actual intentional launch. Install's start hook runs under Home→job locks and only when the job will be started; repeated attempts preserve stop intent when never authorized. Prevent `waitForUpdate` recovery from clearing a person's stop marker.
- [ ] Run native script on CI or a disposable job, and `tests/daemon-writer-lease.test.ts`, `tests/daemon-ownership.test.ts`, service tests, update trial tests, typecheck and whole-branch review. Before asserting platform coverage, read the native-job logs for the new case.
