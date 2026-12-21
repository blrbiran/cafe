# Cafe Home Management Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bind local lifecycle commands to their Home and restart through a valid saved listener change without losing the old process.

**Architecture:** Record the actual listener under the daemon's writer lease, and query that listener through a captured local management object. Ordinary API traffic keeps its existing selection and protocol rules; config parsing distinguishes saved input from runtime address.

**Tech Stack:** TypeScript, Node.js, Zod, YAML, Vitest, existing service-job and daemon writer lease.

**Spec:** [Home management](../specs/2026-12-21-cafe-home-management-design.md), first-stage scope.

## Global Constraints

- Protocol 10, unchanged release bootstrap contract, unchanged `daemon.lock` PID file. No remote lifecycle target or inherited token for lifecycle calls.
- Markdown spec/plan and code changes only; no commits by this worker, no live Home changes. Negative ownership tests use inert stubs.
- YAML `port: 0` remains valid for existing standalone scratch and embedded callers; `config set port` accepts 1–65535. TLS accepts 0–65535.

## Review Focus

1. An old listening port must still report the current Home after a valid config edit; verify a subsequent controlled restart reaches the new port.
2. Manually invalid port must report a repair command but not hide a verified running instance.
3. Missing listener record and live pid cannot authorize an unknown shutdown or a duplicate spawn.
4. A supplied token must not leak into management traffic, and a normal request still respects an explicit daemon address.
5. Reused service label must remain protected by the existing definition checks; run fixture and native CI in the existing isolated setup.

### Task 1: Typed config changes and repair

**Files:** Modify `packages/daemon/src/config.ts`, `packages/cli/src/context.ts`; test `tests/config-keys.test.ts`.

**Interfaces:** Keep `setConfigValue(key: string, value: string, home?: string): CafeConfig`. Introduce `ConfigValidationError` carrying the failing key, display detail and next step; the CLI maps it to `CliError`.

- [ ] Test invalid `port` (`0`, `70000`, `-1`, `1.5`, `abc`, empty), TLS `70000`, and `router.timeoutMs -5` via CLI, assert typed codes, `next` and unchanged original bytes. Test correcting manually invalid existing YAML in place.
- [ ] Run `npm test -- tests/config-keys.test.ts`; expect new failures for invalid values and repair.
- [ ] Load raw YAML for the candidate edit; parse numeric/boolean fields by their schema; keep other input as text. Validate prior to writing, format known config issues, and avoid an online check for port edits.
- [ ] Rerun the config-key and config-contract tests; expect green.

### Task 2: Home-local lifecycle and port transition

**Files:** Add actual-listener sidecar module beside `packages/daemon/src/config.ts`; modify daemon `index.ts`, CLI `context.ts`, `hub.ts`, `groups/daemon.ts`, and service helper only as necessary. Test `tests/daemon-ownership.test.ts`, `tests/daemon-writer-lease.test.ts`.

**Interfaces:** Home-local lookup exposes a captured Home and verified fixed endpoint/Health; restart and explicit start return that proof for the success line. `readDaemonEndpoint(home: string)` reads only a bounded, validated local record; `publishDaemonEndpoint(home: string, record)` returns ownership-aware cleanup. To stop, forward the verified Home/PID to the existing endpoint guard.

- [ ] Add local-only status with env override pointing to a harmless stub and assert zero requests to override. Add controlled standalone scratch port transition plus invalid edited port checks. Add marker readiness and guarded stop assertions without a real foreign daemon.
- [ ] Run the targeted tests to catch env target selection or failed drift handling before implementation.
- [ ] Publish bound plaintext port/PID/Home/start time during startup and clear only the publishing image's file at shutdown. Resolve and verify local instances before control requests. Use existing job identity, request guards and maintenance waits; never fall back to arbitrary PID signals. Use verified local results in status and success output. Check config before restart, keep old endpoint for shutdown, wait its lease and confirm readiness at the new listener.
- [ ] Rerun ownership, writer lease, config, and existing service tests. Cover protocol mismatch and unchanged ordinary explicit-target status; use existing native-service CI and hub-follow gate for full integration.

### Task 3: Operator guidance and handoff

**Files:** `docs/guides/operations.md`, `docs/guides/operations_zh.md`, `skills/cafe/SKILL.md` or its operator reference.

- [ ] Explain captured Home versus ordinary routing and how to clear inherited routing/credentials for broader isolated testing. Describe old-address status/stop and port repair.
- [ ] Record observed RED/GREEN results and gaps (old live PID without endpoint/changed config and native managed transition) for integration reviewer. No commits here.

### Evidence from the first stage

- RED: eight invalid-value cases saved bad values or fell back to `failed`; local status followed the inherited target; an invalid pending listener hid an already-running instance. The separate runtime config write regression lost both saved port edits before the fix.
- Gate for the earlier stage was green: `npm test -- --maxWorkers 1 tests/config-keys.test.ts tests/config-contract.test.ts tests/daemon-ownership.test.ts tests/daemon-writer-lease.test.ts tests/service.test.ts tests/service-job.test.ts tests/release-contract.test.ts` — 134 tests across 7 files. The live restart test used one owned scratch Home with two ports; foreign listeners in tests were inert stubs. Native manager and full hub-follow checks are left to integration.
- Implementation review added pending-port preflight, revalidation before managed start, old endpoint exit confirmation, stale-record recovery, checking an existing writer lease without its PID marker, and preserving `daemon.stopped` across startup failure. Native queue cancellation and support for Fetch-restricted HTTP ports remain first-stage limitations; the latter now get a pre-shutdown diagnostic.
