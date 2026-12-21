# Read-only runtime probe implementation plan

> Implement the first slice in the shared branch with `superpowers:executing-plans`. The coordinator integrates the changes.

**Goal** · A fresh, responsive no-model check gates each read-only Pi/OMP launch and explains transient failures.

**Architecture** · The daemon prepares an absolute executable and exact argv, then passes them to the existing isolated runner and to the worker guard. The daemon owns file identity and the runner owns RPC and child cleanup.

**Tech stack** · Node.js 22+, TypeScript, Vitest and the packaged `.mjs` runner.

**Spec** · [Read-only runtime probe design](../specs/2026-12-21-cafe-runtime-probe-proof-design.md)

## Constraints

Keep protocol 10, current tool allowlists, extension probe protocol 1, no-model RPC, isolated probe environment and compatible-major check. The existing legacy success file is ignored and left on disk. Full artifact identification, extension builds and shared/persistent results require a separate evidence gate.

## Review focus

A legacy success must never skip a new check. Changed executable/extension/script inputs must retry. A path alias should preserve the selected launcher invocation. Noisy subprocesses must consume bounded memory. A genuine tool leak must win over an inconclusive version check.

## 1. Fresh checks and identity

- [x] In `tests/runtime-probe.test.ts` and `tests/team-worker-permissions.test.ts`, assert repeated starts observe current results and a legacy success file is left unchanged. Add a deterministic replacement between version and RPC and assert `probe_unavailable`.
- [x] Run `node scripts/test.mjs tests/runtime-probe.test.ts tests/team-worker-permissions.test.ts` and record the expected failures.
- [x] In `packages/daemon/src/proc/runtime-probe.ts`, delete legacy cache usage and compare native path plus file metadata for the executable, extension and probe script at the observed stages. Remove binary hashing from both the daemon and `scripts/readonly-runtime-probe.mjs`; no production consumer needs it.
- [x] Re-run the target tests and confirm the old successful tool cases still pass.

## 2. Planned invocation and transient diagnosis

- [x] In `tests/team-worker-permissions.test.ts` pin the selected command and argv expected at guard spawn. In `tests/runtime-probe.test.ts` distinguish slow version and RPC phases and exercise bounded output.
- [x] In `packages/daemon/src/supervisor.ts`, pass the successful `ProbeResult.launch` to `spawn` and check current identities immediately before launch. Preserve current worker generation and stop guards. Pass the supervisor PATH to all probe subprocesses, and use the same isolated working directory and profile for version and RPC.
- [x] In the runtime probe and script, bound child output and report subprocess stage, duration and timeout budget. Read the extension error report and cancel the managed process group on daemon shutdown. Preserve the failure classes and process-group cleanup. Put bounded stage details in the worker's existing retry and failure status.
- [x] Run targeted tests and the installed Pi/OMP tests using temporary homes with `CAFE_TEST_REAL_RUNTIMES=1`. Record actual skips and unverified service environments in the handoff to the coordinator.
- [ ] Confirm repository-wide typecheck and release gate on the integrated branch.

Related tests after independent review: 59 passed, two opt-in cases skipped. Before the review fixes, both opt-in runtime checks passed in an isolated run; a subsequent run under heavy load saw one Pi failure without a captured reason, then the isolated Pi retry passed. Direct probes with scratch profiles confirmed Pi 1.7.0 and OMP 19.4.1 each returned nine tools and protocol 1. The service-manager reproduction and real release gate remain outstanding. Persistent success reuse, checkout bundling and sharing in-flight results across worker launches are deferred. After the independent review, remove the digest path outright to avoid an unbounded queue of unnecessary reads.
