# Requester Inbox Rebuild Evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Choose a requester-first candidate representation and establish the limits of retained-local evidence.

**Architecture:** Compare a rebuilt in-memory owner partition against the existing bounded durable-key control. Keep exact journal evidence authoritative and follow the parent/source as well as the child when considering updates.

**Tech Stack:** Node SQLite, TypeScript and isolated Cafe daemons.

**Spec:** [Rebuild the requester inbox from retained questions](../specs/2026-12-16-cafe-requester-inbox-rebuild-design.md), independently reviewed before this plan.

## Global Constraints

The requester key is obtained without modification. Owner digest is private. Do not claim global coverage from local evidence. No ordinary Order writes, schema change, or production access in this evidence slice.

## Review Focus

A stale or absent metadata projection, late parent creation or delivery, an after-COMMIT update failure, two same-label owners, cursor invalidation and a remote question that never arrived.

### Task 1: Compare rebuild and steady-state work

- [ ] Extend `scripts/check-clarification-inbox-index.ts` or a disposable fixture to create real retained publications, including a committed answer not reflected in metadata and a publication absent from its Thread projection. Compare metadata seed and exact reconciliation. A matching log ID and watermark after removal must not imply coverage.
- [ ] Measure bounded owner pages, heap and startup while varying unrelated history and independent owner groups. Compare owner hot-page traversal and one insertion/removal against the current KV probe with 32,768 unrelated keys. Carry a written budget for after-commit ancestor work, with no SQL or writes for ordinary unmapped Orders.
- [ ] Exercise replay order for exact parent creation, question close and delivery, an after-commit failure with view invalidation, acceptance, cancellation, tombstone and retention. Verify that an old generation cursor cannot skip a late insertion and that a same-label different capability cannot discover the issue.
- [ ] In an isolated multi-Host fixture, leave a remote publication entirely missing before catch-up. Verify the scoped result distinguishes this from confirmed absence, and require a new correctness review before integrating a view into CLI inbox.
