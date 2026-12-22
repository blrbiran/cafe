# Bounded Attachment Upload Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refuse predictable attachment limit failures before transfer, and bound the memory of all uploads.

**Architecture:** All callers retain the existing attachment record shape; preflight and actual validation share service-owned configured limits. The HTTP stream has backpressure and disk failure handling. The persistent scoped reservation, bounded disk staging and safe recovery remain separate, as identified by the independent review.

**Tech Stack:** TypeScript, Node streams, SQLite, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-22-cafe-attachment-admission-design.md` (safe first slice per independent review).

## Global Constraints

Existing auth, file and event IDs, successful paths, single-file error, protocol 10 and schema v14 unchanged for this slice. No claim that preflight reserves quota. No unlink inferred from a lost/failed client response. No new reads for zero-attachment sends.

## Review Focus

A size change after preflight stays subject to actual byte limits. Writer failure gets reported without unhandled errors; returning the expected HTTP error is not dependent on deleting live files. A rejected follow-up uses the target's current local cumulative size. Too many files do not open streams. Protect preflight metadata with existing local scope, no additional cross-Host reads.

### Task 1: Backpressure on all raw uploads

**Files:** `packages/daemon/src/server.ts` (only upload helper/route), optional narrow `packages/daemon/src/api/artifact-upload.ts`, `tests/attachments.test.ts` or focused test.

**Round 180 status:** The common HTTP push route uses a bounded Node streaming pipeline isolated from the HTTP response socket. Tests cover slow output, structural per-file limit errors and ordinary downloads; add process interruption and failed-unlink cases with Task 3. CLI ask/reply preflight known file sizes and count using the serving instance and an indexed SQLite sum. Old daemons missing the route and readable sources with no stat size retain their original upload behavior. No quota is reserved and no daemon reaping policy changed.

- [x] Verify slow writer queue stays bounded and byte limit yields `attachment_too_large` both as an internal rejection and from actual HTTP.
- [x] Implement the streaming helper with errors observed from start and an independent response socket.
- [x] Run upload and existing local/remote download tests.

### Task 2: Order attachment manifests

**Files:** `packages/cli/src/groups/orders.ts` (use same helper for ask/reply), dedicated CLI helper, `packages/daemon/src/{artifacts,server}.ts`, `packages/daemon/src/store/artifacts.ts`, CLI process regression.

- [x] Red: CLI ask with too many files returned an error only after staging. The regression checks both the staged rows and the staging directory. A separate Thread-total test covers equality and over-limit; reply uses the same CLI helper.
- [x] Add one bounded preflight of file sizes before upload with a daemon endpoint, use store `SUM(size)` for the local known Thread bytes. Existing submit-and-commit again validates references and actual totals. Do not mint a second source of quota truth or change other upload clients' wire semantics.
- [x] Verify in disposable Homes, typecheck, independently review, and commit first slice.

### Task 3: Scope and reap persistent reservations (follow-on)

Bind upload requests to principal and exact target, reserve per-Home count/bytes and active slots before opening files, retain pre-existing path compatibility and preserve an actionable error after backpressure. Commit attachment references and exact receipt with the event, and reap only expired unreferenced claims in pages. Run all stream, crash-boundary, restore/rollback, concurrent upload and active-versus-expired fixtures before claiming #516 fully solved. Stage with explicit capabilities; no unsafe downgrade to legacy submit for a bound reservation.
