# Pi Applied Resource Drill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan. Checkboxes track delivery.

**Goal:** Verify prepared Pi resource reuse and both mutable controls through real managed workers on the exact installed release.

**Architecture:** `scripts/check-pi-applied-resources.ts` owns isolation, roster lifecycle, cleanup and evidence. `scripts/pi-resource-drill-provider.ts` implements only the small loopback provider and checks Pi's requests. The drill uses the existing `runDaemon`, supervisor, guard, HTTP Orders and exact result APIs.

**Tech Stack:** TypeScript on Node 24, macOS sandbox-exec, Pi 1.7.0 RPC, Cafe HTTP, OpenAI-compatible SSE.

**Spec:** [Pi applied resource drill](../specs/2026-12-15-cafe-pi-applied-resource-drill-design.md).

## Global constraints

- Require an explicit absolute Pi 1.7.0 installed bundle entry and the current absolute Node executable. Keep profile, environment, peer identity, fixture files and credentials synthetic.
- Use a fresh macOS scratch tree and ephemeral loopback addresses. The Pi worker can connect only to the scratch daemon and provider ports. Keep native jobs and the live Root untouched.
- Three arms, each with an initial Order, automatic retry and a fresh daemon process restoring the same Home. Sync just once per arm.
- Separate this evidence from resource materialization and activation, production credential handling, OMP, and launch defaults.

## Review focus

- A version invocation must have no network access or inherited install-root override. Check the installed CLI with the same baseline sandbox that workers use.
- A different process or stale registration must not be mistaken for recovered work. Verify the owned guard PID, process group and start time before signaling, compare new registrations and require actual Orders.
- A visible skill description can mask stale or wrong skill bytes. Match a read tool result by call ID, canonicalize the advertised location and require the expected body-only marker.
- Package resolution can fall back to a different source. Check that the global copy is unique and attribute lookup per launch. Any non-lookup npm invocation fails.
- Fixture failure must stop owned workers and provider. Close the daemon first, bound waits and retain the diagnostic directory only when process cleanup cannot be confirmed.

### Task 1: Implement the isolated lifecycle and its evidence contract

**Files:** Create `scripts/check-pi-applied-resources.ts` and `scripts/pi-resource-drill-provider.ts`.

- [x] Expose `node scripts/check-pi-applied-resources.ts <absolute installed bundle entry>`. Missing-entry and wrong-entry cases exit nonzero without launching a binary.
- [x] Implement isolated daemon subprocesses and the private Pi shim. Verify the real daemon IPC, team sync, auto retry and restore with the repository's fake worker. The worker policy admits exactly the daemon and provider ports and checks an unrelated loopback port. The worker policy is installed before first sync and reused on the same ephemeral port after restart.
- [x] Implement `startProvider()` and its per-Order expectation in `scripts/pi-resource-drill-provider.ts`. Local HTTP checks cover completion and refusal on wrong credential, skill path, read call ID, and failed write with bytes present.
- [x] Prepare the three profiles and source fixtures. Each launch has a separate npm lookup identity. Require the exact final event and worker identity on original Thread/Order readback. Code review tightened the Home read boundary, owner authorization, exact worker policy probe, process cleanup, response validation and per-launch npm attribution.
- [ ] Run the opt-in drill on the installed Pi. Require nine proved phases, with prepared input stable and both mutable controls observing expected drift. The automated approval check blocked this invocation and requires explicit authorization for the installed entry. Repository-local checks and earlier version readback do not satisfy the native lifecycle step.

### Task 2: Record results and integration

**Files:** `docs/superpowers/specs/2026-12-12-cafe-headless-worker-extensions-design.md`, `docs/handoff/handoff.md`.

- [x] Record the verified standalone version, local evidence and blocked lifecycle verdict in the existing worker design. Keep actual credentials, personal paths and raw output out of tracked docs.
- [x] Record the operator-dependent blockers and ledger recommendations in Round 133 of the handoff. The receiving agent checks live Git references and Health.
- [ ] Close the lifecycle gate only after the authorized installed-runtime run. The recorded local verification is independent of that gate.
