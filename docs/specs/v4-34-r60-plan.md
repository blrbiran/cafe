# Terminal Recovery and Exact Observer Evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development. Implement each tested unit independently.

**Goal:** Confirm actual terminal recovery after eligible cancels, release new work held behind a cancelled manual dialog, and let observers recover the exact reply in a digest.

**Architecture:** Reuse runtime status and the existing cancel and decline paths. Bind observer evidence to journal envelopes and preserve existing permissions and preview size.

**Tech Stack:** TypeScript, Node WebSocket/HTTP, React, Vitest.

**Spec:** [Terminal recovery](v4-34-cancel-recovery-and-evidence.md), [observer evidence](v4-35-observer-evidence.md).

## Global constraints

- Cancel and journal before the first asynchronous wait, with a shared 1.5-second ceiling for observing eligible local OMP sessions.
- Preserve the old client contract for absent receipt fields and the existing unqualified read for older digests.
- Keep the 120/280 preview, existing read authorization, and exact Order targeting.
- Isolated runtime checks use local fixtures. Paid probes and personal settings migration require separate approval.

## Review focus

- Dialog end while still busy, disconnect/replacement, and an HTTP result that could be lost when cancel becomes asynchronous.
- A manually blocked prompt belongs to an exact cancelled Order. A cancelled queued neighbour cannot change the first Order's prompt policy.
- Use the same Order and reply envelope when a follow-up or another final took place after digest emission.
- A missing journal or old digest must disclose incomplete provenance.

### Task 1: Terminal recovery and manual dialog handling

- [ ] Add regression cases to `tests/waiting-for-input.test.ts` and `tests/pi-extension.test.ts` for the conditions above, continuing to assert actual next-Order replies. Extend Web and CLI focused tests where they cover existing receipt wording.
- [ ] Run the focused cases and verify they fail at the expected behavior.
- [ ] Define `CancelResult` in protocol with optional `recovered: string[]`. In `Daemon.cancel()` record eligible exact `ask` targets and live peers, cancel and cascade synchronously, then observe local status only until the shared deadline. `server.ts` awaits `cancel()` and all direct tests handle the async signature. CLI, MCP, and Web consume the same result. Web shows bilingual feedback tied to the exact cancelled Order using the existing status region.
- [ ] In `pi-extension/src/cafe.ts`, keep the exact abort guard. Reuse the dialog queue decline path with its immediate variant only after that dialog's Order is cancelled. Reject later arrivals with `unavailable: true, started: false` before acknowledgement until the dialog closes.
- [ ] Run focused tests, TypeScript and Web checks, then exercise actual Pi and OMP with the isolated PTY if available. Show the diff and commit this task once reviewed.

### Task 2: Exact observer evidence

- [ ] Extend `observer-read` and `pi-extension` tests with an omitted-middle marker, a conflicting follow-up and matching event IDs in the rendered digest and retrieved reply. Exercise old digest shape and unavailable journals.
- [ ] Run the focused cases and verify the failure distinguishes old and new Order evidence.
- [ ] Pick one journal final in `fullLatestReply`, expose optional digest field `lastReplyEventId`, mark fallback excerpts incomplete, and include reply event IDs in exact `orderResult`. In Pi/OMP and Bridge messages and the observer playbook, use exact `threadId`/`orderId` reads supported by that runtime. Display journal IDs in tool and exact CLI output. Use the actual closed status for historical observer reads.
- [ ] Run `npm test -- --maxWorkers=1 tests/observer-read.test.ts tests/observer-watch.test.ts tests/observer-digest.test.ts tests/pi-extension.test.ts tests/cross-turn-task-status.test.ts`, then show the diff and commit after review.

### Task 3: Verify, integrate and hand off

- [ ] Record separately the installed runtime evidence for #304 and facts still needed in v4-33. Keep #289 coverage delivery at the design stage until its lifecycle and cross-Host contracts are specified.
- [ ] Verify root/Web typechecks, Web build, full serial test suite, offline routing evaluation and isolated release smoke. Recheck any failures without changing timing to make the tests pass.
- [ ] Record test results and the copyable ledger retests in handoff. Locally merge the verified branch, verify the merged tree, deploy local Root when idle, check health/team/doctor, and push only that verified round as authorized.
