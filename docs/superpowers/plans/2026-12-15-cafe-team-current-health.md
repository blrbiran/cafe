# Team Cards Show Current Work Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop showing retained historical failures as a warning on each team roster.

**Architecture:** Keep the existing server outcome fields and calendar-free team data flow. The card and drawer render operational roster information from their existing response; history stays in the channel.

**Tech Stack:** TypeScript, React, Vitest/happy-dom.

**Spec:** [Team cards show current work](../specs/2026-12-15-cafe-team-current-health-design.md).

## Global Constraints

No new request, timer, schema, per-Order write, or fresh-count promise. Shared API counts retain their existing meaning.

## Review Focus

Older payload still sends failures; the open count and partial warning survive; roster waiting and source warning remain; details still open the channel; no extra request on unrelated Thread movement.

### Task 1: Remove retained failure warnings from both roster surfaces

**Files:** `tests/web-observer-badge.test.tsx`, `packages/web/src/pages/Teams.tsx`, `packages/web/src/i18n.ts`.

**Interfaces:** Consume existing `TeamView` including optional historical outcomes. Do not change `TeamView` or its producers.

- [x] Add a bilingual DOM regression using a nonzero historical failure count, `openThreads: 2`, `partial: true`, and a waiting member. Assert the visible card and its opened drawer retain open/waiting/partial information and do not contain the historical failure string. Click Open Channel and assert the selected channel route.
- [x] Run `npm test -- tests/web-observer-badge.test.tsx -t 'historical outcomes'`; both cases failed on old roster badges.
- [x] Remove the two historical badges in `Teams.tsx`, their unused `failedThreads` i18n entries and an unused Thread-state subscription; preserve waiting, roster warnings, channel action and refresh behavior.
- [x] Run `npm test -- tests/web-observer-badge.test.tsx tests/web-activity-deps.test.tsx tests/teams-api.test.ts` and `npm run check --workspace @cafe/web`; the original server outcome counts and fetch control remain covered.
- [x] The product slice was committed and independently reviewed; no React regression findings. Historical counts are unchanged at the API.
