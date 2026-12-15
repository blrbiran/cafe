# Bounded Team Goals and Review Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a project run one bounded Cafe goal and settle an evidence dispute without routine human relaying.

**Architecture:** The guides describe an ordinary Order and an explicit independent review. The project owner supplies a short standing policy; existing Order receipts and the ledger carry evidence without a Cafe ledger integration.

**Tech Stack:** Cafe Pi/OMP delegated Orders, Markdown, optionally issuemd CLI.

**Spec:** [Bounded team goals and review disagreements](../specs/2026-12-16-cafe-team-goals-and-review-design.md).

## Global Constraints

No runtime, schema, authorization, external ledger or Orca change. Put standing policy in the project and necessary references in the goal brief, not in every model call. Preserve old criteria and contrary evidence. Use only generic fixtures in tracked files.

## Review Focus

A manually attributed report is not the reviewer’s answer. An independent observer Order is not automatically a linked dependency or part of cancel. A repeated claim or late result is not a new goal. A missing required verification case is not equivalence. No ledger authorization means no write.

### Task 1: Guide and project playbook

**Files:** `docs/guides/team-goals.md`, `docs/guides/team-goals_zh.md`, and a link from each existing `teams` guide.

**Interfaces:** ordinary Cafe Order, exact `(threadId, orderId)` result, explicit observer review, one authoritative ledger and an authorized local writer.

- [x] Establish the existing evidence baseline: `npm test -- tests/web-observer-badge.test.tsx tests/notice-close.test.ts tests/cancel-cascade.test.ts tests/thread-delete.test.ts tests/clarification-direct.test.ts --maxWorkers 2`. Expected: all pass; the existing open-parent cancel and direct clarification paths are not new hard-stop proof.
- [x] Write the paired user guides with a copyable brief, standing authorization policy, anchored exact read, disputes, and parking/reopening. Use the same outcome vocabulary where possible; prefer references to duplicating procedures already in the Teams guide.
- [x] Exercise three cases: equal observable outcome on an alternate implementation, an unmet required guarantee, and an optional residual to retire only with authority. Verify two negative controls: same evidence does not merit further work, and an unverified/attributed review or failed ledger write does not count as approval. Use local source and existing regression results for real cases; use a fresh synthetic ledger for guarded CLI previews and structural checks. Do not change the source ledger. Record outcomes and limitations in the handoff; keep any external feedback derivative out of the published diff.
- [x] Check guide links and whitespace and request a fresh review of the resulting work before merge.
