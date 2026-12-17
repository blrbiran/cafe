# Bind updater to its Home Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restrict public update and rollback to the selected Home's fixed local endpoint and refuse known writer conflicts before publication.

**Architecture:** The coordinator is the only production resolver; the CLI no longer supplies the generic daemon URL. Its optional explicit `base` stays an internal fixture seam. Carry a per-call verification function with the resolved base through apply and rollback. It revalidates configured port and rejects an answering foreign Home, live PID marker or active manager when silence is inconsistent with a stopped predecessor.

**Tech Stack:** TypeScript, Node HTTP, packaged CLI, Vitest.

**Spec:** [Durable Cafe control slices — writer handoff](../specs/2026-12-17-cafe-durable-control-slices-design.md#writer-handoff), independently reviewed; activation and recovery remain separate.

## Global Constraints

No native registration or user Home, no new operation or schema, no default v2 handoff, no lease-as-absence inference, no effect via a new endpoint after configuration drift. `CAFE_DAEMON` remains valid elsewhere. Existing proxy injection for the native fixture is internal, not exposed by CLI.

## Review Focus

Fixed versus port-zero config; explicit alternate endpoint; same-port foreign Health on read status; positive active marker without matching Health; config changed while drain was outstanding; snapshot redirect cannot report candidate readiness. Preserve genuine empty/offline fixture and normal apply/rollback. Keep the outer HTTP deadline in existing health/read middleware.

### Task 1: Select the endpoint and refuse observed conflicts

**Files:** `packages/cli/src/update.ts`, `packages/cli/src/groups/update.ts`, `tests/update.test.ts`.

- [ ] Test public `update apply --file ...` and `update rollback` with an unrelated explicit override: `update_endpoint_mismatch` before requests or pointer changes. Test zero fixed port separately. Test `update status --json` ignores another Home's Health, and changing config after a successful drain cannot authorize shutdown or pointer switch. Test no configured listener with a live legacy-PID witness; apply and implicit/explicit rollback all refuse publication when the selected Home still has positive running evidence. This may use the internal lock-neutral test manager but must not bypass endpoint selection.
- [ ] Run scoped `node scripts/test.mjs --maxWorkers 2 tests/update.test.ts -t 'configured endpoint|writer evidence'`; observe existing behavior lacks the guard.
- [ ] Add shared `resolveUpdateEndpoint(home, { mutation? }): string` and make `ApplyOptions.base` / `RollbackOptions.base` optional. No-base path resolves configured loopback, rejects mismatched explicit `CAFE_DAEMON` mutation and validates selection again before stop and publication. Preserve the exact caller mode through implicit rollback. `update status` and `check` no longer accept arbitrary Health identity. Home resolver runs before an npm artifact download; no root trust/bootstrap before resolution.
- [ ] Refuse when the public mutation observes no selected Home and either the existing manager observation shows active or the historical `daemon.lock` contains a live PID; do not delete PID markers or use them to signal a process. Repeat positive check while holding the writer lease before pointer publication. `waitHealthy` uses `redirect: 'error'`; a changed configured local port cannot become a second recovery probe. Internal injected-base fixtures retain proxy behavior.
- [ ] Run scoped and full existing updater fixtures, typecheck, diff check and independent review. Commit the verified slice; do not advertise v2 or make claims about actual launchd/systemd quiescence.
