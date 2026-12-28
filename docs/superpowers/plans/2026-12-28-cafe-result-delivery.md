# Cafe Result Delivery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a delegated request's delivery status and the destination of its result unambiguous; fix the related trial-use feedback.

**Architecture:** Execution remains an Order fact; delivery uses the existing journal and indexed child evidence. Determine display and waiting from that result. Keep runtime wake, Web display, and team command preflight as separate changes.

**Tech Stack:** TypeScript, SQLite, Vitest, React, Chromium.

**Spec:** [Cafe result delivery](../specs/2026-12-28-cafe-result-delivery-design.md)

## Global Constraints

No new task table, scheduler, subscription protocol, dependency, npm version or tag. Existing raw states remain readable. Keep externally supplied issue ledger read-only. Tests use scratch Homes and no live teams. Add new test files rather than rewriting old acceptance tests; if an old test pins behavior that must change, report the conflict. Commit each coherent slice only after review and verification.

## Review Focus

Reports and child closes in the same millisecond; new work after a report; pending children after old reports; result evidence capped or temporarily absent; wake arrival vs injection with overlapping child completions; preview when daemon is stopped, mismatch or roster held; two same-duty people and offline/remote/mixed teams.

### Task 1: Delivery evidence and CLI (#573, #575)

- [ ] Add `tests/result-delivery-round200.test.ts`: early report before same-ms recorded child close remains awaiting; identical report retries while working keep receipt; after closure same text can cover the work; another round invalidates earlier coverage; incomplete evidence cannot prove done. Add `tests/cli-delivery-round200.test.ts`: working or awaiting state beats old report, missing evidence cannot start report grace, queued `shownStatus` and raw status both present, list never confuses a closed Order with delivered work.
- [ ] Run focused files to verify RED.
- [ ] Update report evidence in `protocol/src/index.ts`, daemon `domain/thread-state.ts`, `domain/order-result.ts`, `services/thread-views.ts`, `store.ts` and report deduplication in `daemon.ts`. Use one coverage predicate and exact written round markers. Keep author scope and the defer conflict. Account for a positive local work observation and avoid declaring completeness from a truncated exact view. Watch for legacy untracked exact history and label its limits.
- [ ] Update `protocol/src/order-wait.ts`, `cli/src/follow.ts`, `cli/src/thread-row.ts`, and `cli/src/groups/core.ts` so current status governs waiting and CLI text/JSON use the same read-only status (`shownStatus`). Preserve existing explicit raw filters and exit compatibility; do not make silence a failure or a delivered result. Keep old API shapes additive.
- [ ] Run new files and `result-*`, `child-rounds`, `cli-follow`, `thread-lookup` and `order-wait-contract` tests. Review contract changes before merge.

### Task 2: Runtime result destination and diagnostics (#573, #576, #579)

- [ ] Add `tests/pi-delivery-round200.test.ts` using `tests/harness/pi-extension.ts`: two distinct parent Orders, hold both children, start first wake, then finish the second child, call `cafe_reply(finalResult)` and prove it wrote to the first parent only. Also add a case for explicit wrong/ambiguous destination and a fixed model-output-budget reason without leaking raw text.
- [ ] Run focused tests RED, then place the parent pair on the queued delegated wake in `packages/pi-extension/src/{cafe,self-reload}.ts`, activate when injecting (do not allow an already injected wake to be overtaken), and clear at run end. Preserve explicit report and cancellation paths and active request behavior. Do not assume updating a map on incoming child close means the model is handling that wake. Constrain the output-budget classifier to strong provider evidence and keep existing classes.
- [ ] Add a playbook/guide line that eligible independent pieces go to review before unrelated work completes; keep integrated results tested and merge permissions untouched. Run delegated, restart, playbook and reason checks.

### Task 3: Visible people and progress (#578, #580, #577)

- [ ] Add focused Web cases for same-duty replies retaining name, child task rows with distinct badges for completed, pending, attention and cancelled, offline vs explicitly stopped background members, and an update after a stop/start response. Prefer real `check:web` for the client/daemon seam if fixture scope permits.
- [ ] Run RED, then reuse labels in `web/src/{display,outcome}.ts`, `Pill` and `outcome` in `pages/Conversation.tsx`. Compute counts from displayed rows, account for moved/historical child turns, keep failure-first ordering and zh/en. Reuse member `run` in `agents.ts`/`Shell.tsx` and share the roster refresh after local actions. Do not assert remote state based on offline counts.
- [ ] Run Web tests, build and real browser checks.

### Task 4: Team start (#571, #572)

- [ ] Add process fixture for a selected member preview: plain stdout plan, six original JSON fields, no unrelated access/TUI names. Add preview with no reachable daemon and preview selecting a held member in a synced roster; assert preview never auto-starts, changes supervisor, or publishes a roster.
- [ ] Run RED, then use `groups/team.ts`, `team-roster.ts` and shared daemon `/api/team-start` preflight in `server.ts`/`supervisor.ts` if safely factored. Use existing protocol/version checks in no-restart mode for preview, keep execution/preview response types separate. Distinguish startable vs blocked, never claim `--force` overrides the daemon. Filter notices by selected members, while access still sees the full roster. Scope #574 out.
- [ ] Run new fixture, `v4-31-cli`, `supervisor-team` and path-authorization tests.

### Task 5: Verify, integrate and hand off

- [ ] Typecheck; full suite once; Web check/build/Chromium and offline routing evaluation. Independently review all changed code. If a paid validation would only retest a deterministic guarantee, skip it and state the limits.
- [ ] Update release notes (unreleased only), lasting rules and Round 200 handoff. Move Round 199 snapshot and preserve the pending feed-back from the previous checkout. Include per-issue handoff in copyable plain text and note pending real Discord, actual model/workers and cross-host cases. Never write current HEAD as a fixed value.
- [ ] Show diff/stat, commit with attribution, merge local `main`, push only the approved `origin main`, verify CI. Keep production processes untouched if a running user's work would be interrupted; report why and the next safe step. Deliver chat-only numbered executive summary of at most 10 lines.
