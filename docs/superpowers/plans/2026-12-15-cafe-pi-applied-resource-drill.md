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

- [ ] Expose `node scripts/check-pi-applied-resources.ts <absolute installed bundle entry>`. Verify the initial missing-entry command is nonzero before implementation. Reject a noncanonical release, unsupported platform or version without trying a fallback binary.
- [ ] Create isolated scratch daemons as subprocesses with `runDaemon({ bind: "127.0.0.1", port: 0 })`. Report readiness after the real startup completes. Supply a private PATH `pi` shim for each arm. The shim executes only the installed entry under the Home/file/network restrictions and records its effective arm settings. Check an unapproved loopback port while proving the fixture ports work.
- [ ] Implement `startProvider()` and its per-Order expectation in `scripts/pi-resource-drill-provider.ts`. Assert model, auth, tool schemas, current context, canonical `<location>` and actual read result. Request a single relative write, check its output and reply once. Propagate failed assertions to the runner before accepting any result.
- [ ] Prepare the three profiles and source fixtures. Before each recovered launch change the trusted project/global resources, with the same package version and paths. The prepared arm continues using the first synthetic selection; check context freshness and the expected lookup log for each phase.
- [ ] Drive `/api/team-sync`, worker observation, `/api/orders` and `/api/threads/<threadId>/result?orderId=<orderId>` through the real entry points. Require completed exact results, old-group exit, changed daemon and worker PID after restore, and both earlier Order results after restore.
- [ ] Exercise the missing-entry and wrong-entry usage cases, typecheck, and run the opt-in drill on the installed Pi. Require nine proved phases, with prepared input stable and both mutable controls observing their expected drift. Review source and rerun after any changes.

### Task 2: Record results and integration

**Files:** `docs/superpowers/specs/2026-12-12-cafe-headless-worker-extensions-design.md`, `docs/handoff/handoff.md`.

- [ ] Record the verified version, observed inputs/results and evidence limits. Keep credentials, paths, synthetic archives and raw output out of tracked docs.
- [ ] Recheck verification at the merge target. Record the latest operator-dependent blockers, ledger recommendations and Git status by reference rather than a fixed HEAD.
