# Managed daemon role evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Establish whether a self-describing managed role can be introduced for fresh native jobs without weakening role, writer or rollback safety.

**Architecture:** Reuse the production service rendering, manager observation, writer lease and update paths in an isolated checkout and Homes. Keep support and filesystem generation evidence separate, and return here with a revised, implementable product scope before changing default behavior.

**Tech Stack:** TypeScript, packed Cafe binaries, launchd, systemd user manager, native release fixtures.

**Spec:** [Managed daemon role contract](../specs/2026-12-15-cafe-managed-service-role-design.md), after independent review; [interrupted install evidence](2026-12-15-native-receipt-evidence-spike.md) remains separate.

## Global Constraints

No real Home/job, business Store, role migration, release publication, persistent feature knob, protocol or business schema change. Qualify only work in which the exact manager/account and known packed artifacts are authorized before starting. A fixture passes only for what it executes and observes. Do not commit synthetic product support outside a separately accepted product implementation.

## Review Focus

- No config but old Store/enrollment remains → not fresh (Task 1).
- Same Home with standalone Root running against child fallback → no implicit conversion (Task 1).
- Fresh TLS Root reports `isRoot` but lacks CA signing → fail the signing control (Task 2).
- Inactive but queued managed candidate → no terminal receipt (Task 2).
- Same version and launcher, changed payload, and older CLI on unloaded definition → refuse migration if either path cannot preserve the real predecessor or definition (Task 3).

### Task 1: Characterize current command and startup boundaries

**Files to exercise:** `packages/cli/src/groups/daemon.ts`, `packages/cli/src/groups/root.ts`, `packages/cli/src/groups/core.ts`, `packages/daemon/src/index.ts`, `packages/daemon/src/server.ts`, `packages/daemon/src/config.ts`.

**Produces:** A decision matrix with checked before/after fixture file fingerprints and a list of role writers, not a second startup implementation.

- [ ] Use isolated fixture Homes to compare empty Home, ordinary child/Root config, no config with a prior Store/TLS fixture, and a same-Home standalone Root with a child fallback. Record the preview and active role; an unknown role or contradictory Health is ineligible for fresh adoption.
- [ ] Trace legitimate startup and API config writes before and after a role override in a private draft of the target artifact. Assert a conflicting request does not create or change role config, Store or TLS files. Assert a non-role hot update does not materialize the override.

### Task 2: Prove fresh native install readiness

**Files to exercise:** `packages/cli/src/service.ts`, `packages/cli/src/service-job.ts`, `packages/daemon/src/index.ts`, `packages/daemon/src/tls/store.ts`.

**Consumes:** Task 1's startup ordering and no-write assertions. **Produces:** Attributable manager/PID/Home/role/readback results or a gate failure.

- [ ] In the authorized manager environments, run owned/foreign/unknown controls using fresh fixture labels. Test the exact `--managed-role=root` and `--managed-role=daemon` vectors, malformed and contradictory vectors, and effective vs disk identity. Read launchd disabled override and Linux effective argv, environment, enablement and queued-job state separately.
- [ ] Prove an intentionally inactive completion using definition, enablement and no queued job, and a running completion using native PID plus matching Health. Run the Root signing positive control against a one-use scratch enrollment. Verify that wrong-role attempts do not consume it. Retain no live test job beyond the approved fixture.

### Task 3: Prove installed artifact compatibility

**Files to exercise:** `packages/cli/src/update.ts`, `packages/cli/src/update-managed-recovery.ts`, `packages/cli/src/service-job.ts`.

**Consumes:** Task 2's exact launch contract and independently verified release artifacts. **Produces:** A support matrix for apply, explicit rollback, and both old-manager observation states.

- [ ] Compare candidate and predecessor for CLI role support without launching in an existing Home. Verify a same-version different-payload candidate is rejected before replacement of the selected release. Check no `lastGood`, staged older `current` chosen by install, wrong-role candidate and incompatible automatic and explicit rollback.
- [ ] Exercise the older maintenance CLI against the new definition in both loaded and unloaded isolated fixtures. Record any old mutator that gets past its ownership gate; keep adoption out of the product unless independently addressed.
- [ ] Register evidence in the role design and decide whether a fresh-only product implementation is viable. If the environment or findings block it, keep the current grammar and record the blocker. A product plan and code start only after the native and compatibility proofs exist.
