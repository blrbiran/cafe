# Headless Dialog Observation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show a managed worker's automatic dialog cancellation in local status and the existing passive team digest.

**Architecture:** Count at the existing supervisor response callback. Publish bounded worker-level observations via existing status and digest paths, never via Order events. Deduplicate notice-only digests independently of the Thread cursor.

**Tech Stack:** TypeScript, Zod, Node subprocesses, Vitest, installed OMP RPC.

**Spec:** [v4-37](v4-37-headless-dialog-observation.md)

## Global Constraints

No prompt content, inferred Order association, durable history, cross-Host rollout guarantee, or new UI/Order lifecycle. No change to the cancellation answers, dialog cap, lease, or observer wake cadence. All runtime validation uses a scratch profile with a loopback scripted provider.

## Review Focus

- Replacement process must not inherit a notice: exercise stop/start of the real child fixture.
- `notify` / native prompt withdrawals are not cancellation responses: send these alongside one blocking frame and assert count is `1`.
- An existing digest with the same `since` cannot swallow a new notice: assert two separate deliveries with the same Thread cursor using the actual CafeClient observer path.
- The worker's applied channel alone receives the notice; inspect a second observer in another channel and a bare status/digest.
- Repeated ticks with no new dialogs send no new notice and cannot wake the observer. Keep the passive path and regression tests for OMP's `nextTurn` behavior.

### Task 1: Record and show the observed runtime fact

**Files:** `packages/daemon/src/supervisor.ts`, `packages/protocol/src/index.ts`, `packages/protocol/src/client.ts`, `packages/daemon/src/daemon.ts`, `packages/cli/src/main.ts`, `packages/pi-extension/src/cafe.ts`, `packages/cli/src/bridge/session-host.ts`; `tests/headless-dialog-observation.test.ts`.

**Interface:** `Supervisor.takeDialogCancellations(channel: string): HeadlessDialogCancellation[]` returns at most 20 new entries from current live local team workers and marks only those published. The common render function is `headlessDialogCancellationText(who: string, count: number): string`.

- [ ] Write an isolated team worker fixture that sends `notify`, `cancel` and gated `form` RPC frames, verifies the response, and stays running. Seed a waiting-only digest first. Assert `/api/baristas` exposes `dialogCancellations` with `count: 1`, then `onDigest` sees `{team: "lab", member: "dev", count: 1}` at the unchanged cursor; neither contains dialog text. Assert the other channel sees nothing, extra intervals emit no repeat, and restarting without a form clears the field.
- [ ] Run `npm test -- --maxWorkers=1 --reporter=dot tests/headless-dialog-observation.test.ts` and confirm the current code reports no cancellation observation.
- [ ] Update the supervisor and schema. Store a per-launch observation and count of sent observations on the Worker only, update inside the existing callback after checking the child, drop state on replacement/exit, and reuse the existing `/api/baristas` projection. Include the `launchId` only in the digest. Add the optional array and client dedupe key (ID/count for each notice), pass it through the existing passive renderers, and show a timestamped line in `cafe barista list`.
- [ ] Re-run the integration test, RPC dialog, waiting, observer and extension suites. Verify with one installed OMP worker under the same production supervisor wiring, including recovery to a next Order, a local status read and an observer digest. Run full serial tests, typechecks, routing and release smoke before merging.
- [ ] Independently review the implementation, apply/retest findings, and commit with a diff shown first.
