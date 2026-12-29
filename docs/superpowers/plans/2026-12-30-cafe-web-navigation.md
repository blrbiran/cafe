# Cafe Web Navigation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Open at recent conversation content and keep explicitly stopped teams out of the live rail.

**Architecture:** A bounded conversation-window store owns latest/older request identity; rendering scrolls to a stable content anchor without changing history ordering. The rail combines local committed stop intent and live registry presence without rebuilding usage stats.

**Tech Stack:** TypeScript, React, WebSocket, Vitest and Playwright.

**Spec:** `docs/superpowers/specs/2026-12-30-cafe-web-navigation-design.md` (independent review incorporated).

## Global Constraints

No new persistent state, storage schema, reverse-sort setting, or poll. Keep zh/en and one facts section; do not break Feed close/focus, Notice, or Teams recoverability. No production daemon, private session or external data in tests.

## Review Focus

Latest page after cap, late old-turn report, user reading while a live event arrives, old fetch response after thread change, stopped vs offline/TUI/failed, CLI action while browser stays on Feed.

### Task 1: Recoverable latest window and reading anchor (#582)

**Files:** `packages/web/src/{store.ts,pages/Conversation.tsx,i18n.ts}`, `tests/web-detail-bounded.test.ts`, real browser checks in `scripts/check-web.ts` or focused companion.

- [ ] Red: load an older page when at cap (tail gap detected); go latest and recover dropped events; race a prior thread or older-page response without replacing the current window. Add keyboard and visible anchor checks for long normal and late-report conversations.
- [ ] In the store, expose a current-thread return-to-latest action with request identity and single page fetch only when needed. Guard older/initial success/failure; preserve live events and authoritative history cursor. Keep O(cap) space.
- [ ] Use stable order/event markers in Conversation; initial and explicit latest positioning only, preserving viewport when old/new content joins. Keep the default chronological flow and a localized native button. Document fallback when the bounded latest page has no visible body.
- [ ] Green: related Vitest and real browser; verify keyboard, late report and no extra navigation fetch for the untruncated case. Commit.

### Task 2: Live rail with complete Teams directory (#581)

**Files:** `packages/web/src/{Shell.tsx,agents.ts,teams.ts,store.ts,pages/Teams.tsx}`, supervisor and daemon committed-roster notification points, targeted Web and daemon tests.

- [ ] Red: explicitly stopped local background roster with no online member is omitted from the real rail, remains in Teams with Start, and right after start/stop change without a page reload. Unknown, failure and online TUI stay visible.
- [ ] Put the visibility predicate with team grouping; the Teams directory reuses the same stop fact. Publish a small committed stop/roster snapshot on browser attach and relevant state changes (coalesced); don't add a registry-driven call to heavyweight `/api/teams`. Keep normal live registry presence independent. A successful start intent shows a launch failure rather than hiding it.
- [ ] Green: group and state regression, reconnect and Teams control browser checks; confirm no new periodic I/O. Commit.
