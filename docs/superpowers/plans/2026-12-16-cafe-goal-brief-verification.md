# Goal Brief Verification Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give a Cafe team a short, auditable way to choose tests before work and reconcile results afterward.

**Architecture:** One bilingual guide and one specification. Team policy defines authority, the front door coordinates through existing Orders, and the repository owns verification commands and gates.

**Tech Stack:** Markdown and repository-owned verification commands.

**Spec:** [Bounded team goals and review disagreements](../specs/2026-12-16-cafe-team-goals-and-review-design.md), amended after independent review.

## Global Constraints

No runtime, scheduler or ledger changes. A review does not expand scope. Consult the project's own CI and rules. Keep native stop/restart evidence separate from ordinary goal verification.

## Review Focus

A routine repair, a changed acceptance assertion, an out-of-scope test conflict, zero selected checks, and a run without a lesson. A result must remain readable from the exact original Order.

### Task 1: Update and walk the guide

**Files:** `docs/guides/team-goals.md`, `docs/guides/team-goals_zh.md`.

- [ ] Extend the existing export example with non-goals, a revision, edits allowed, policy, verification and a stop budget.
- [ ] Show how to map a criterion to a check and disclose exclusions, when to wait for independent approval, when to open a new authorized goal, and how to report a behavior-level change to a test. Keep an optional actionable lesson with the original report.
- [ ] Walk the export example for a routine fix and an out-of-scope contract conflict. Compare the new guide to the existing trial evidence. Mark fresh authorized real-model and active-stop drills pending. Verify bilingual parity and `git diff --check`, then commit.
