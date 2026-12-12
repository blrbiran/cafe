# Owned launchd install recovery implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Recover the prior owned macOS definition, configuration and running service after a rejected install.

**Architecture:** One file-image primitive serves both config and definition replacement. The existing job lock owns lifecycle decisions; the Home writer lease owns paired file changes while launchd is absent. Bound readback by the native PID and Home health.

**Tech Stack:** TypeScript, Node filesystem, launchd, Vitest.

**Spec:** [Owned launchd install recovery](../specs/2026-12-13-cafe-owned-launchd-install-recovery-design.md).

## Global constraints

- No effect on foreign/unknown jobs, update retargeting or Linux install. No B2 claim.
- Avoid starting an originally idle or unloaded definition; never overwrite file changes from another actor.

## Review focus

- Manager-loaded versus enabled, stale file images and an unload error before config writes.
- Partial activation and file changes on either side of the writer lease.
- Previously running versus previously standalone or idle.
- Primary command failure when restored launch or health readback also fails.
- Exact bytes, mode, and PID handshake.

### Task 1. Compensate the owned launchd replacement

- [ ] Add failing cases to `tests/service.test.ts` using its manager double, including active old replacement and inactive file, a changed config that must preserve the candidate, failed unload before config mutation, and rejected restoration. Expect `service_install_failed` only on verified recovery, otherwise `service_install_recovery_required`.
- [ ] Extract `readFileImage` and `replaceFileImage` into `packages/daemon/src/proc/file-image.ts` and reuse the writer in `config.ts`. Introduce `loaded` in `ServiceJobObservation` and lock-scoped launchd unload/absence/bootstrap checks in `packages/cli/src/service-job.ts`.
- [ ] Wire the install sequence and recovery into `packages/cli/src/service.ts`, and add a PID check to the existing `assertNotForeign` path for `groups/daemon.ts`. Keep Linux path unchanged. Validate and restore config first, under the lease, then verify the recovered manager and daemon after releasing the lease.
- [ ] Run service/service-job, managed-update and CLI verification. Try native failure in a unique job label and scratch Home; never use the real service label. Review, report gaps and commit.
