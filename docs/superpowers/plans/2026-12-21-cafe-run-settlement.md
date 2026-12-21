# Cafe Run Settlement Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans with superpowers:test-driven-development to implement each task. The owner approved proceeding directly. Leave commits to the coordinator.

**Goal:** Keep interrupted and unverified Pi/OMP output from becoming a completed Order, while preserving normal answers and explicit results.

**Architecture:** Keep the host event adapters and one settlement function in `packages/pi-extension/src/cafe.ts`. Associate a terminal assistant message with its current run segment and Order, then use the existing Order handle for final, interim or decline.

**Tech Stack:** TypeScript, Node.js 22.19+, Vitest, temporary Cafe daemon and fake Pi/OMP hosts.

**Spec:** [Pi 和 OMP 的 Order 结算](../specs/2026-12-21-cafe-run-settlement-design.md)

## Global Constraints

- Use the existing protocol 10 events. Keep daemon, external issue ledger, production Home and task grant architecture outside the change.
- A successful short implicit reply uses the existing single RPC. Leave normal queue handling, task stop and #425 process reaping in place.
- Verify each defect with an observed red test. Run focused tests and typecheck before handing back. The coordinator owns the full-suite integration gate and commits.

## Review Focus

- Pi can report `aborted: false` even when the latest assistant was still using a tool. Task 1 asserts that tool text is never final.
- OMP can include a prior run's valid stop in its transcript. Task 1 drives an empty current segment with a stale snapshot and asserts no final.
- Synthetic tool start and failure are insufficient to infer prior action. Task 1 tests unknown and successful tool evidence separately.
- A real shutdown can arrive before normal settlement or while a committed defer response is in flight. Task 2 tests both outcomes with the actual daemon journal.
- A foreign wake can leave normal-looking assistant text after local progress. Task 1 asserts only local progress survives.

### Task 1 — Host evidence and incomplete replies

**Files:** `packages/pi-extension/src/cafe.ts`, `tests/harness/pi-extension.ts`, `tests/pi-extension-run-failure.test.ts`, `tests/pi-extension.test.ts` and the OMP event assertions in `tests/pi-extension-session.test.ts`.

- [x] Add `stopReason: "stop"` to the `assistant()` success fixture. Add regressions that drive Pi's settled hook and OMP's terminal end separately. Assert no accepted final for abort with useful text, a normal end with a tool lead-in, a missing stop reason and an OMP continuation with only old context in its terminal snapshot. Assert useful owned text is interim, headless decline omits dialog attribution, and unknown `started` is absent. Update previous assertions that depended on inferred dialog causes or treated attempted tool calls as executed. Pin a successful tool result separately from a synthetic tool failure.
- [x] Run `npm test -- tests/pi-extension-run-failure.test.ts tests/pi-extension.test.ts tests/pi-extension-session.test.ts`. Confirm new cases fail on emitted final, attributed dialog cap, or optimistic `started`.
- [x] Represent a missing reason explicitly in `RunEnding`. Store the current terminal assistant observation on `Working`, including source message and extracted text. Require explicit `stop`, owned nonempty text and no tool call for implicit final. OMP confirms the last assistant message against the live observation. Clear terminal evidence on a continued `agent_start`, retain earlier text, and process foreign/takeover scope as in the spec. Add a single unsuccessful-outcome writer that filters partial progress, posts at most one interim and declines with truthful tri-state evidence.
- [x] Re-run the three focused test files plus `tests/run-reply.test.ts`.

### Task 2 — Reuse settlement at shutdown

**Files:** `packages/pi-extension/src/cafe.ts`, `tests/pi-extension.test.ts`.

- [x] Add shutdown-before-settle and shutdown-during-explicit-defer tests. Assert an interrupted active Order retains useful progress without a final, a never-consumed queued Order is declined with `started: false`, and an explicitly deferred Order retains `taskStatus: "awaiting_report"` without extra `orderDecline` RPC, including when the receipt is lost. Verify follow-up lifecycle notifications cannot submit a second result.
- [x] Run the targeted tests and confirm shutdown bypasses the existing explicit-submission guard or drops captured progress.
- [x] Put the shared settlement Promise on `Working`; take it before awaiting the explicit submission. Keep the captured client through a bounded shutdown and suppress new drain while closing. Delegate the active Order to `finish(w, end, ctx)` and keep queued decline handling on the same shutdown path. Preserve the existing grant cleanup/reap path in `onRunEnd` and check cancellation before subsequent writes.
- [x] Run `npm test -- tests/pi-extension-run-failure.test.ts tests/pi-extension.test.ts tests/pi-extension-session.test.ts tests/pi-extension-task-stop.test.ts tests/pi-extension-delegation.test.ts tests/pi-extension-late-report.test.ts tests/run-reply.test.ts`, `npm run typecheck`, and `git diff --check`. Report pending real Pi/OMP stop/restart evidence separately from local fixture results.
