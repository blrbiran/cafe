# Effective Startup Role Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep an effective startup override and later explicit role changes out of unrelated daemon saves.

**Architecture:** Carry one resolved startup scalar to the daemon, TLS and startup log/discovery. The existing loaded config retains its persistence role. A shared runtime save helper takes the current disk fallback instead of an override or a stale startup copy.

**Tech Stack:** TypeScript, Vitest, loopback Cafe HTTP/TLS.

**Spec:** [Effective startup role](../specs/2026-12-15-cafe-effective-startup-role-design.md) (independently reviewed).

## Global Constraints

No new flags, service definition format, writer lock, package activation, protocol, or schema change. Preserve existing non-role override and simultaneous write semantics.

## Review Focus

- Temporary Root over a child config: Health and config report Root; normal save does not persist it.
- Later completed explicit role edit: an unrelated daemon save preserves the edited disk role.
- TLS bootstrap selects the same effective role as Health; its saves preserve the disk fallback.
- Unoverridden startup and direct `Daemon` construction fall back to config; `pending` remains a disk comparison.
- Explicit CLI persistence and the active TLS fingerprint display keep existing behavior.

### Task 1: Separate the roles and verify persistence

**Files:** `packages/daemon/src/index.ts`, `packages/daemon/src/daemon.ts`, `packages/daemon/src/config.ts`, tests `tests/config-contract.test.ts` (or the closest isolated runtime fixture).

**Interface:** `DaemonOptions.mode?: CafeConfig["mode"]` is the effective role. `saveRuntimeConfig(cfg: CafeConfig, home: string): void` preserves the current disk `mode` for a long-lived runtime config; explicit persistence retains `saveConfig`.

- [x] Start a scratch child Home with a Root override. Assert effective Health/config, disk role before and after a rename, and the mode of the next unoverridden start. In a separate case apply a disk role change while running and verify a later ordinary save preserves it. Exercise the Root override with local TLS and a signing-capable CA rather than inferring it from `isRoot` alone.
- [x] Run `npm test -- tests/config-contract.test.ts`. Expected: the first save writes the override or stale role and the new assertions fail. Observed both failures.
- [x] Resolve `opts.mode ?? config.mode` without changing `config.mode`; use the resolved role for log, bootstrap, daemon initialization and discovery. Replace long-lived saves with the shared helper, leave explicit persistence untouched.
- [x] Verify the two review cases red then green: an unrelated invalid setting does not prevent reading a valid role, and a config save failure leaves the previous Root address in force. Discovery handles the save failure and retries.
- [x] Run targeted config, TLS, writer-lease, uplink and host-address tests and project typecheck. The combined verification with the roster tests passed 70/70; typecheck passed.
