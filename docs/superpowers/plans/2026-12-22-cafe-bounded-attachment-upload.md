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

- [ ] Red: use slow writable and assert queue remains bounded independently of upload size. Check remaining bytes stop being written when over limit, preserve `attachment_too_large`, abort and writer-error cleanup.
- [ ] Implement a bounded streaming helper using Node's existing flow control, observing write errors from start; enforce byte maximum before each write. Keep structured rejection available to the HTTP caller. Ensure per-request file cleanup never unlinks a committed attachment.
- [ ] Run scoped tests and normal existing attachment/download tests.

### Task 2: Order attachment manifests

**Files:** `packages/cli/src/groups/orders.ts` (use same helper for ask/reply), dedicated CLI helper, `packages/daemon/src/{artifacts,server}.ts`, `packages/daemon/src/store/artifacts.ts`, CLI process regression.

- [ ] Red: ask/reply with too many files and existing Thread total over configured limit do not change staging or create an Order. In-range requests and text-only requests continue as before.
- [ ] Add one bounded preflight of file sizes before upload with a daemon endpoint, use store `SUM(size)` for the local known Thread bytes. Existing submit-and-commit again validates references and actual totals. Do not mint a second source of quota truth or change other upload clients' wire semantics.
- [ ] Verify in disposable Homes, typecheck, independently review, then commit first slice.

### Task 3: Scope and reap persistent reservations (follow-on)

Bind upload requests to principal and exact target, reserve per-Home count/bytes and active slots before opening files, retain pre-existing path compatibility and preserve an actionable error after backpressure. Commit attachment references and exact receipt with the event, and reap only expired unreferenced claims in pages. Run all stream, crash-boundary, restore/rollback, concurrent upload and active-versus-expired fixtures before claiming #516 fully solved. Stage with explicit capabilities; no unsafe downgrade to legacy submit for a bound reservation.
