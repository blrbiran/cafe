# Order Waits and Observer Close-out Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Identify a reported terminal wait in exact Order reads and keep supplemental observer review off the default result path.

**Architecture:** The CLI joins its existing registry response with the viewed Order in its text renderer. The existing shared playbook defines the default close-out and the evidence required from an explicit observer review.

**Tech Stack:** TypeScript, Commander, Vitest, Cafe agent tools and documentation.

**Spec:** [Order waits and observer close-out](../specs/2026-12-13-cafe-order-waits-and-observer-close-design.md)

## Global Constraints

- Preserve the exact Order and Thread scopes, persisted states, deadlines and cancellation behavior. Keep current JSON shapes and the existing read count.
- Use existing protected defer/report tools only on supported Orders. No new protocol, schema, Notice behavior or parallel model turns.
- Keep the paired live-team retest separate from assertions on generated instructions.

## Review Focus

- A cached busy record can retain a dialog after Root loss. Always identify the observation as `Last reported:`.
- A list of active assignments can be explicitly empty. A legacy singular assignment cannot override that list.
- A closed or historical Order cannot appear blocked by a live dialog.
- A supplemental review and a required approval have different consequences. Turn timeout and silence cannot satisfy the dependency.
- The read-only observer still has one path to return its routine evidence and one combined path for urgent findings.

## Task 1. Present the exact terminal wait in CLI text

**Files:** `packages/cli/src/groups/core.ts`, `tests/cli.test.ts`.

**Interface:** Add a CLI-local `orderWaitingLines(agents: Iterable<AgentRecord>, threadId: string, orderId: string, status: ThreadMeta["status"] | undefined): string[]`. Call it in the normal and `--order` text paths. Read optional `status` from the existing result response. Use `isOpenStatus` and `waitingText` from `@cafe/protocol`.

- [ ] Extend the existing fake HTTP CLI cases. An open exact Order and the current Thread show `Last reported: omp#1@stub is waiting for an answer in its terminal` on a busy record with matching dialog and assignment IDs. The prompt title is absent. A cached remote match has the same qualifier. Ensure a match with only the legacy active pair is rendered, while wrong IDs, an empty authoritative array, offline, a closed older Order, and an older response without `status` produce no hint. Assert JSON stays unchanged.
- [ ] Run `node_modules/.bin/vitest run tests/cli.test.ts -t 'last-reported terminal wait'`. Expect the text assertions to fail on the baseline.
- [ ] Implement the join and put the hint alongside the current task status and exact Order details. Carry no dialog text beyond the exact address and opening time.
- [ ] Re-run the target test and `node_modules/.bin/vitest run tests/cli.test.ts`. Check `git diff --check` and commit the CLI behavior and test together.

## Task 2. Update the observer close-out instructions

**Files:** `packages/protocol/src/index.ts`, `tests/observer-watch.test.ts`, `skills/cafe/SKILL.md`, `docs/specs/v4-26-observer-watch-and-record.md`, `docs/specs/v4-35-observer-evidence.md`.

**Interface:** Change `renderTeamPlaybook` for front doors and observers. Leave tool input schemas unchanged. Update the `RoutingDecision.whyNot` comment to describe #331’s candidate-bounded model exclusions accurately.

- [ ] Replace the old mandatory-end-question expectation in `observer-watch` with assertions on the rendered default, separate supplemental review, required-review incomplete status, and evidence attribution. Preserve absence in a team without an observer, read-only batch handling and urgent escalation.
- [ ] Run `node_modules/.bin/vitest run tests/observer-watch.test.ts tests/playbook-boundaries.test.ts`. Expect the new default assertions to fail against the old instructions.
- [ ] Change the shared instructions to publish verified evidence promptly, with a fresh directly addressed nondelegated review only when useful or requested. Give the nonblocking tool or CLI path appropriate to the runtime. Require exact parent and review references, attribution and coverage. Preserve required approval semantics at timeout. Update the skill and supersession notes in both historical specs.
- [ ] Re-run the target tests. Then run typecheck, offline routing evaluation, Web check/build, full tests without retries, and offline release smoke. Commit the rendered behavior, tests and related documentation.

## Live verification remaining

Use fresh team sessions and the r139 workload with short and busy observers. Read back the exact parent and review Orders. Count routine close-out Orders, measure from the last required result to the parent report, verify supplemental references and confirm that an unsatisfied required review leaves the work incomplete. Record this separately from the deterministic tests. No paid-model run is implicit in this plan.
