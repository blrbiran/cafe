# Immutable Release Preflight Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Protect every installed `releases/<version>` from replacement and hold the Home writer lease through apply publication.

**Architecture:** Use the existing maintenance lock for cooperating installers and preserve the legacy selectable layout. Treat a byte-and-mode-identical installed tree as the same artifact. Lease backup and pointer/state publication together, then release before start.

**Tech Stack:** TypeScript, Node filesystem primitives, existing update test packages and sidecar lease.

**Spec:** [Bounded update drain, independent review](../specs/2026-12-15-cafe-bounded-update-drain-design.md#independent-review-disposition).

## Global Constraints

This slice preserves `current -> releases/<version>`, same-artifact reinstall, first pre-migration backup, explicit rollback, launchd witness paths and current online apply contract. It makes no claims about other installed updaters ignoring the current lock, online PID/Home receipt binding, uncertain native job completion or automatic drain expiry. Distinct same-version artifacts refuse before any drain or shutdown until selectable-generation paths can be migrated together.

## Review Focus

A matching launcher is insufficient; exercise different payload bytes. Directory reuse must preserve the original inode and first backup. A lost lease at the time of publication must prevent a backup and pointer change. Validate the private archive actually unpacked. Do not let a different file kind or an out-of-tree link stand in for validated bytes.

### Task 1: First publication and exact reuse

**Files:** `packages/cli/src/update.ts`; optional focused `packages/cli/src/update-artifact.ts`; `tests/update.test.ts`.

- [x] Add a two-archive regression: identical launcher and version, different payload. Reject before drain/stop and preserve `current`, the installed tree, and backups. Pin identical reinstall's original inode and first backup.
- [x] Observe the overwrite/reuse failures before the fix.
- [x] Snapshot the archive privately before checksum, metadata or extraction. Validate paths, kinds, modes, bytes and contained links. Reject hard-linked file aliases; verify unchanged bytes after each probe, across the staging copy and before publication or reuse. An occupied version that cannot be proven equivalent refuses; a new version uses one rename.
- [x] Re-run red/green, invalid-package, rollback and repeat-backup cases, including the probe, copy, and late-staging negative controls.

### Task 2: Hold writer lease across the publication interval

**Files:** `packages/cli/src/update.ts`, `tests/update.test.ts`.

- [x] Prove a competing writer cannot take the Home lease during artifact publication, backup or pointer switch, and that the candidate acquires it before becoming healthy. Use the existing SQLite sidecar and real subprocess fixture.
- [x] Reuse `acquireDaemonLease(home)` after `waitDaemonLeaseFree(home)`. Revalidate and publish the prepared artifact, then take the backup, record pending state, and switch `current` within the lease; release before `startRelease`. A late artifact refusal must neither claim the canonical backup nor leave a pending state. Keep the reviewed rollback lease order untouched.
- [x] Re-run relevant update tests and typecheck; independent source review before integration.
