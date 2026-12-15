# Interrupted Roster Recovery Status Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose a fenced interrupted sync through the existing local team recovery surface.

**Architecture:** Observe the result of intent recovery in `Supervisor`, project it with applied roster state, and render it through the shared CLI recovery renderer. Keep it transient and present only for a still-fenced roster.

**Tech Stack:** TypeScript, Vitest, existing team state and CLI.

**Spec:** [Interrupted roster recovery status](../specs/2026-12-15-cafe-interrupted-roster-recovery-status-design.md) (independently reviewed).

## Global Constraints

No new durable state, process action, automatic reauthorization, replicated field, protocol, or business schema change. Existing directory authorization gates remain intact.

## Review Focus

- Unconfirmed old group: return a local wait without running the validator or starting a duplicate.
- Failed validator or retry: existing structured reason or log-only fallback; raw exception stays in local logs.
- Removed/stopped/held/terminal/running member: preserve existing meaning and diagnostics at roster level even with no affected member.
- Successful reconcile, including zero starts: clear the observation only after durable commit.
- CLI local or remote selection: no green matching-roster check for the local fence, no remote member attribution.

### Task 1: Project the interrupted intent

**Files:** `packages/daemon/src/supervisor.ts`, `packages/daemon/src/server.ts`, `packages/protocol/src/index.ts`, `packages/cli/src/team-roster.ts`, `packages/cli/src/doctor.ts`, `packages/cli/src/groups/team.ts`; tests `tests/team-sync-recovery.test.ts`, `tests/v4-31-cli.test.ts`.

**Interface:** Optional local `syncRecovery` with `state: "waiting"` or `state: "blocked"`, `members: string[]`, and a structured reason for the blocked case. The existing `restoreFailures` and persisted `held` are unchanged.

- [x] Copy the committing fixture for rejection, and cover an owned live group. Assert `syncRecovery` differs between the cases, the desired member is not shown as starting, deliberate stops remain stops, and the saved intent survives. Finish one reconcile and assert the observation disappears. Add a focused rendering case with an empty affected member set and a matching roster.
- [x] Run `npm test -- tests/team-sync-recovery.test.ts tests/v4-31-cli.test.ts`. Expected: new assertions fail on missing recovery data or a false green. Observed all three failures.
- [x] Record the transient result for failed validation/commit/retry and unconfirmed process exit. Project it only for current intent and applicable members. Clear it on durable commit and retirement. Forward over `/api/team-rosters`; render with `teamRestoreNotes` in status and doctor.
- [x] Verify the review cases red then green: a failed new commit replaces an old wait, retry guidance uses sync, and a local diagnostic does not describe a remote roster's workers.
- [x] Verify the two files and project typecheck. The combined verification with the role tests passed 70/70; typecheck passed.
