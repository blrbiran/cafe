# Forward Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Return a witnessed launchd candidate to service when this updater's automatic rollback is refused by the second schema check.

**Architecture:** `update.ts` shares fallback preparation and holds the compatibility decision under the existing writer lease. A narrow launchd method in `service-job.ts` owns positive stopped/enabled readback at the native command boundary. Upgrade callers see the original failure plus a separate recovery status, not platform details.

**Tech Stack:** TypeScript, Node 24 SQLite and loopback HTTP, Vitest, launchd adapter.

**Spec:** `docs/superpowers/specs/2026-12-14-cafe-forward-recovery-after-fenced-rollback-design.md` (independent design and re-review before this plan).

## Global Constraints

- Only automatic fallback of a verified, different-version managed launchd apply within the same locked operation can start a candidate.
- Explicit rollback, systemd, standalone, early refusal, unknown schema, and other errors retain their refusal behavior. No business schema, replication/agent protocol, collection flag, daemon startup, enablement or service definition changes. The PID/Home guard is an optional extension to the existing shutdown HTTP handler.
- No native job registration without separate approval. No alternate runner for actions denied by the harness. Work only with released fixture processes in tests.

## Review Focus

- Positive loaded idle state and complete disabled-override readback; never start from transitions or a disabled or unverifiable job (task 1).
- A fresh process already restarted by the manager needs zero commands (task 2).
- The stopped candidate needs a successful shutdown acknowledgement and must have a compatible verified staged release (task 2).
- Writable schema advances under the lease; a refused fallback never touches `current`, `lastGood`, or backup evidence (task 2).
- Preserve operation/result even when the new PID is unverified or snapshot belongs to another epoch (task 2).

### Task 1: Positively start the same idle launchd job

**Files:** `packages/cli/src/service-job.ts`, `tests/service.test.ts`.

**Interfaces:** Locked `startIdleLaunchd(home: string, expected: FileImage, verifySelection: () => void): boolean`. `false` means valid same job not known idle yet; unsafe/unreadable evidence rejects. `true` means command submitted successfully, not online.

- [ ] Add mocked command tests: `not running` without PID and complete `print-disabled` with no target disable issues one `kickstart`; PID/transition issues zero; disabled, unreadable readback, and changed file/selection issue zero.
- [ ] Run `npm test -- tests/service.test.ts -t 'idle launchd' --maxWorkers=1` and confirm the absent method makes the new cases fail.
- [ ] Implement through the existing observation/parser, requiring a positive `state = not running` and no PID. Parse well-formed override readback (exact declared label key; no duplicates or unknown rows). The caller can only present the exact generated Cafe definition, with `RunAtLoad` and no `Disabled`; check file and selection again before invoking the existing native kickstart. Do not change generic `start`.
- [ ] Run `npm test -- tests/service.test.ts --maxWorkers=1`; expect all passing.

### Task 2: Recover the verified candidate, not the refused rollback

**Files:** `packages/cli/src/update.ts`, `packages/cli/src/update-managed-recovery.ts` (this attempt's candidate witness and confirmation), `tests/update.test.ts`.

**Interfaces:** internal typed `SchemaTooNew` carries observed schema. Internal `switchRollback(home, base, from, back, recovery?)` does the first check, acknowledged stop, wait, and second check under lease. Optional recovery input from `applyLocked` only: an owned native job lock, verified original PID, health timeout, and current candidate version. Explicit calls without that input.

- [ ] Extend the fixture minimally to run real candidate/predecessor children through a local fake launchd runner. Model current PID/mode and override status only, not launchd internals. Hold the SQLite lifetime writer lease; advance from 12 to 13 before shutdown releases it. Scope snapshot failure to original candidate PID. Expect `rolledBack=false`, original Health error, schema refusal and online evidence, `current=candidate`, `lastGood=predecessor`, no pending, intact backup, and exactly three launches (original, failed-health candidate, recovered candidate) with the latter two PIDs different. Add cases for replacement already running (no extra kickstart), missing shutdown acknowledgement, and readiness failure (never claim online). Use task 1 for changed/disabled and transitional command eligibility; include changed candidate witness or same-version control.
- [ ] Run the new managed tests via `npm test -- tests/update.test.ts -t 'managed schema fence' --maxWorkers=1`. Confirm baseline leaves candidate offline without the expected recovery receipt.
- [ ] Route explicit and automatic through the same fallback sequence. Bound `runCli` schema probes. Before probing candidate ceiling, match the typed second refusal and acknowledged shutdown and recheck captured generation, unit and config under writer lease. After release, wait for the old PID to depart and inspect replacement or initiate a single guarded start. Confirm matching Home/version/non-draining, manager PID and generation around snapshot and signal unverified status on failure. Preserve `rolledBack=false`, no promotion, and original application error. Do not route new recovery through retarget or generic standalone start.
- [ ] Run `npm test -- tests/update.test.ts tests/service.test.ts tests/service-install-linux.test.ts --maxWorkers=1` and typecheck. Inspect difference before committing.

### Task 3: Prepare and run the native gate only when approved

**Files:** native coverage in `scripts/check-managed-collection.ts` if approved, otherwise leave a concrete receipt checklist in the design and handoff; no synthetic green receipt in place of native verification.

- [ ] Original PID alone gets a failed snapshot through the local proxy. At its shutdown, create and read back the exact synthetic collection Order and confirm 13 under the real candidate. Only then forward shutdown, with the guarded PID/Home headers and response unmodified. Confirm the original PID exited, the new PID matches the manager and verified listener, `current` stays selected and both original results read back; verify explicit rollback still refuses. Do not use any real job, Home, peer, backup, or paid requests.
- [ ] Run the full suite once before integration, in the integrator worktree/branch. Preserve the wall clock and slow-test output. No replication stress/page gate unless touching replication or storage, no feature advertisement or npm release.
