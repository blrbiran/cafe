# Observer Acceptance Replay Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reproduce the two-role manual observation round trip for #289/#300 in a checked-in, offline replay and reject a broken or contaminated evidence path.

**Architecture:** Use the root daemon implementation, two isolated installed OMP processes, a synthetic Cafe worker and a loopback scripted SSE provider. Audit the exact five messages sent to the provider, the Orders' journals and the original Customer's receipt. No product or paid provider code changes.

**Tech Stack:** Node.js ESM, macOS `sandbox-exec`, OMP RPC, Cafe protocol and daemon.

**Spec:** [v4-40-observer-acceptance-replay.md](../../specs/v4-40-observer-acceptance-replay.md)

## Global Constraints

- Use explicit absolute `OMP_BIN`, Node ≥22.19, scratch data inside ignored `output/`, process-group cleanup, local-only networking and no shared data/config or discovery.
- Roles have exactly `cafe_result` and `cafe_ask` respectively. Only five loopback requests; no paid branch, tool-name hints, or manual copy into the final report. A positive mechanical result is not a semantic pass.

## Review Focus

- Live registry role/PID does not match the launched process: reject.
- Ordinary activity tries to trigger the observer before the manual question: reject before emitting a completion.
- Marker or alternative follow-up enters the wrong tool result or leaks early: reject.
- Original digest sent but not received by the observer: reject from the serialized review input.
- Parent transport closes failed, from the wrong agent, or without Customer receiving the same final: reject.

---

### Task 1: Run and audit the isolated manual scenario

**Files:** Create `scripts/observer-acceptance-replay.mjs`, one standalone executable fixture. Document its invocation in the spec.

**Interfaces:** `OMP_BIN=/absolute/omp node scripts/observer-acceptance-replay.mjs` is the only run mode. Stdout names the scratch directory and emits `{mode:"scripted", phases, exactOriginal, finalRelayed, semanticAcceptance:"not-run"}` on success. Any unsupported platform, runtime failure or mismatch exits nonzero.

- [ ] **Step 1: Build the fixture assertions first.** Require the exact phases `snapshot`, `front-door-ask`, `observer-read`, `observer-continuation`, `front-door-continuation`. Check the registered member PIDs, exact tool lists, original digest excerpt (original event ID and separate tail, no fresh marker), opposite follow-up current, exact observer arguments, paired tool calls/results, daemon read identity and the parent Customer receipt. `CAFE_OBSERVER_REPLAY_CONTROL=wrong-order` is a negative control: script a latest-Order read instead of the original; reject before processing the observer continuation and never report success.
- [ ] **Step 2: Run the command before there is a runner.** Expect nonzero (entry point absent), then during implementation use the negative control to prove the evidence assertion fails for a realistic wrong Order.
- [ ] **Step 3: Implement the two-role scripted runner.** Follow prior loopback OMP launch shape but provide independent scratch profiles and role-specific endpoint paths, allow read only of runtime/system dependencies, repo packages, and the scratch directory. Use the daemon's `orderResult` boundary for exact read recording and the registration/journal for actor checks. Use `sendScripted(res, {text, tool})` to write a single role's canned SSE from the audited phase. Use an explicit fresh unicast `cafe_ask` with `wait:true` and customer/worker peer separation. Enforce a deadline and release only scratch handles/process groups on exit.
- [ ] **Step 4: Run the positive and negative controls.** Correct run exits 0 and prints all five phases; wrong-order control exits nonzero naming mismatched Order evidence; an unset `OMP_BIN` exits nonzero; run `node --check` and `git diff --check`. Check no provider credentials/config/real paths appear in provider bodies (runtime-generated scratch path strings are not production identifiers).
- [ ] **Step 5: Review and commit.** Independent code review the offline replay and its claims, show staged diff, commit only the spec, plan and executable. Paid adapter and semantic run remain a separate approved work item.
