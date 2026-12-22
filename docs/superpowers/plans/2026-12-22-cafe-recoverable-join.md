# Recoverable Home Enrollment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Join an already-used Home without losing old work or making old history network-readable.

**Architecture:** A complete staged enrollment plus a fenced, durable Home selection; old history is a local read-only namespace. A first safety slice closes the remaining old-data admission gaps without making the selection live.

**Tech Stack:** TypeScript, SQLite, Node TLS, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-22-cafe-recoverable-join-design.md`, decision in §3 after independent review.

## Global Constraints

Protocol 10. Document any necessary writer floor change before activation. Keep existing authenticated re-enrollment; no generic name upsert, data copy or required manual data repair for healthy used Homes. Disposable Homes only for failure probes.

## Review Focus

An invitation with a different name cannot bypass first-join admission. Test stopped old TLS and old plaintext Homes. A pre-activation interruption cannot make legacy files look joined. An old binary cannot serve a converted namespace. Old IDs that are unknown in the active namespace cannot trigger a remote fetch when opened in the local archive.

### Task 1: Protect first-join paths before adding activation

**Files:** `packages/cli/src/groups/core.ts`, `packages/daemon/src/store/hosts.ts`, `tests/tls-cli.test.ts`.

- [ ] Red: add renamed used TLS and used plaintext-with-history CLI invite cases; expect `join_requires_local_transition` and unchanged config and existing credentials. Start with persisted config directly and confirm original history reads. Retain fresh and already-enrolled coverage.
- [ ] Verify expected red with `./node_modules/.bin/vitest run tests/tls-cli.test.ts --maxWorkers=1 -t 'used standalone'`.
- [ ] Implement a read-only, keyed/existence-only predicate for prior local authority and history; in first join run it while holding the writer lease, before publishing or replacing assets; reject a live writer without relying on the invited name. Do not select a new identity or alter the active Store in this slice.
- [ ] Run TLS CLI/enrollment tests and typecheck; independently review, then commit safety slice if green.

### Task 2: Authoritative selection and writer fence

- [ ] Define `HomeEnrollment` with one prepared claim and active generation, its validated TLS accessor, explicit config projection, and a persisted namespace selector. Pin pre/post-COMMIT tests including interrupted config sync, rotation of the selected leaf, now-ambiguous legacy recovery and concurrent different invites. Rerun on old binary and backup/rollback fixtures before enabling.
- [ ] Define the bounded control state carried into the active Store (identity/credentials and worker/roster user intent, not derived observations or old replication queues) and evidence for old accepted work. Fault-test across staging, selection and DB reopen. Stay off by default until Task 3.

### Task 3: Local archive and running-Home cutover

- [ ] Use local archive reader for list, pre-limit search, detail/exact result, attachment and historical replay with tested local authorization. Keep all network reads, WebSocket/SSE, cross-Host proxies, writes and replication attached to the active namespace only.
- [ ] Wire same-release, lease-checked transition to proper active work admission and stop state; verify active old work completes, an explicitly stopped Home stays stopped, and an authenticated Root link is reported only after the new instance establishes it.
- [ ] Independently review core state transitions and authorization. Run packed, disposable two-Home test on persisted settings, restore/release acceptance, whole suite, typecheck, and Store/replication scale gates before integration.
