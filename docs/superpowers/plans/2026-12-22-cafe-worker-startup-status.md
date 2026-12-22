# Cafe Worker Startup Status Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One supervised startup receipt across Web and CLI, cancellable retries, and independent Order/task stop display.

**Architecture:** Supervisor projects the current lifecycle in memory; the daemon supplies local, same-guard registration evidence. Clients render the additive startup view, while Order and task stop remain independent facts.

**Tech Stack:** TypeScript, Node child processes, React, Vitest, existing HTTP routes.

**Spec:** `docs/superpowers/specs/2026-12-22-cafe-worker-startup-status-design.md` (independently reviewed).

## Global Constraints

- Keep protocol 10, schema v14 and the current per-launch read-only runtime check.
- No runtime success cache, extra durable state, polling outside the relevant UI or authority changes.
- Preserve existing admission, retry budgets and durable desired/hold behavior.
- No external ledger edit, legacy data mutation, or npm publication.

## Review Focus

- A live guard without a verified registration must not read as online (task 1).
- A delayed probe or stale peer must not resurrect a stopped/replaced worker (task 1).
- The CLI must not call a new same-key worker the result of the old start (task 2).
- A stale GET or failed refresh cannot undo a Web action receipt (task 2).
- A later turn's stop must not appear on an exact unrelated old Order (task 3).

### Task 1: Authoritative startup projection and cleanup

Files: `packages/protocol/src/views.ts`, `packages/daemon/src/supervisor.ts`, `packages/daemon/src/daemon.ts`, `scripts/readonly-runtime-probe.mjs`, `packages/daemon/src/proc/runtime-probe.ts`; tests `tests/team-worker-permissions.test.ts`, `tests/runtime-probe.test.ts` and a registration integration test.

- [ ] Assert `worker.startup.phase` is `checking`, then `retrying` with `retryAt`, and `starting` after a guard starts without a registration. Assert an in-flight probe is cancelled on removal and cannot create a guard; assert other workers still start.
- [ ] Add registration checks for current local managed peer in the exact worker group, stale close and unknown group. Run the targeted test files for the red results.
- [ ] Add `WorkerStartup` (`checking | retrying | starting | online | needs_attention` discriminated by `phase`) and shared `SupervisedWorker` read type. Add volatile `instanceId`, a single retry scheduler and worker-scoped `AbortController`; preserve legacy fields. Supersession uses retirement. `observeRegistration(record, isCurrent)` binds only to an earlier exact live guard, with no OS reads in `list()`.
- [ ] Report timeout child facts as observed before cleanup. Re-run targeted tests and typecheck. Inspect diff; commit the verified stage.

### Task 2: CLI and Web consume the same facts

Files: `packages/daemon/src/server.ts`, `packages/cli/src/{context.ts,groups/barista.ts,groups/team.ts}`, `packages/web/src/{api.ts,i18n.ts,ui/SettingsDrawer.tsx}`, a focused Web refresh hook; tests `tests/cli.test.ts`, `tests/web-settings-sections.test.tsx`.

- [ ] Assert CLI observes only the member/instance from its receipt, ends bounded waits honestly on read error/replacement, and never deletes based on observation. Assert Web renders retry and allows Stop, ignores delayed old GETs, and reports POST/DELETE success independently of failed refresh.
- [ ] Run targeted red tests. Filter the HTTP single-member start reply by requested member. Use the exact response ID with a bounded observation and old-daemon fallback. `team start` progress reads the shared `startup` phase.
- [ ] Reuse the exact DELETE. Scope one abortable GET to member-section/document visibility, with a bounded timer and a mutation generation so GET cannot overwrite a newer action. Use stable row keys and localized plain-language phase messages.
- [ ] Run CLI/Web tests and both typechecks. Inspect diff; commit the verified stage.

### Task 3: Order and task stop presentation

Files: `packages/cli/src/{thread-row.ts,groups/core.ts}`, `packages/daemon/src/server.ts`, `packages/web/src/pages/Conversation.tsx`; tests `tests/cli.test.ts`, `tests/web-task-stop.test.tsx`, `tests/task-stop.test.ts`.

- [ ] Assert a `done` row stays `done` with a distinct `task: stopped` or unconfirmed label. Assert exact Order responses don't borrow later stops. Check immediate Web receipt without another Order event. Run targeted red tests.
- [ ] Preserve the base Order status. Project exact stop metadata via `taskStopOf` on the exact read. Display Web's receipt while waiting for queried state. Don't change the stop operation or the task completion test.
- [ ] Run targeted tests; inspect diff and commit the verified stage.

### Task 4: Evidence and integration

- [ ] Use `npm run gate:release`, real Pi/OMP in isolated Homes (native launchd where available), final package and runtime/UI smoke. Report any failure or skipped verification with evidence. Do not use existing VM or snapshots without access authorization.
- [ ] Obtain independent code review, address verified issues and rerun relevant gates; complete handoff and archive previous round. Show diffs before committing. Merge locally to main, check remote, typecheck, push once authorized gates permit and verify CI; restart existing daemon only with the applicable authorization, and verify PID/protocol/schema/Web/doctor/logs.
