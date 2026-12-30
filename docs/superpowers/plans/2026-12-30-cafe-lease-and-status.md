# Cafe lease and status Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep accepted work on its original assignment when the local loop pauses, and filter conversations by the status readers actually see.

**Architecture:** The Order shell owns timing; the reducer owns failover and replay. The Thread list makes one final match on the projected view, with a conservative query bound in SQLite and a composite cursor.

**Tech Stack:** TypeScript, Node timers, SQLite, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-30-cafe-lease-and-status-design.md`

## Global Constraints

No new configuration knob, wire fields, or duplicate authoritative state. Do not touch a live Home during testing. Independent review before merge.

## Review Focus

Pause and input callback ordering; non-durable socket close after ack and committed-failure replay; queued/awaiting_report not treated as terminal success; earlier-turn children and sparse, cross-Host pagination; preserve raw child response/cursor and Hub activity warning.

### Task 1: Execution lease

**Files:** `packages/daemon/src/orders/shell.ts`, `packages/daemon/src/domain/order-core.ts`, `packages/daemon/src/daemon.ts`, `tests/order-core.test.ts`, `tests/order-shell-timers.test.ts`, `tests/heartbeat.test.ts`.

**Interfaces:** Reuse `OrderShell.input` and `OrderInput.timer`; allow a heartbeat failure reason derived from the shared pause observer; don't introduce a wire enum. `failTarget` must never dispatch another candidate from an acked failure, including replay. Deadline checks belong before accepting late progress/final at the owner's ingress, reusing the existing deadline state rather than deriving a second timer decision.

- [ ] Pin the red regressions: accepted with/without started plus another candidate publishes failure, clears lease and closes instead of dispatching; an artificial loop stall crossing the lease lets a subsequent heartbeat and reply keep the exact Order; silent counterpart and crossed absolute deadline end as such. Verify both timeline and reason.
- [ ] `node_modules/.bin/vitest run tests/order-core.test.ts tests/heartbeat.test.ts tests/order-shell-timers.test.ts` demonstrates expected failures.
- [ ] Use one unref'ed half-interval sampler per shell; use wall and monotonic gap and per-lease expiry/token, one retry window no longer than two heartbeat intervals. Preserve pending ack/fanout-grace semantics, reconcile current deadline first, keep exact assignment validation. Change the shared failure fold instead of only timer effects. Keep pause observations out of the journal except a truthful terminal reason if recovery did not yield liveness.
- [ ] Re-run the focused suite and agent-liveness/deadline/queue tests. Show diff before commit.

### Task 2: Visible Thread filter

**Files:** `packages/protocol/src/index.ts`, `packages/protocol/src/thread-facts.ts`, `packages/daemon/src/server.ts`, `packages/daemon/src/store/threads.ts`, `packages/cli/src/groups/core.ts`, `packages/cli/src/hub.ts`, `tests/thread-lookup.test.ts`, `tests/task-list-projection.test.ts`.

**Interfaces:** `THREAD_STATUS_FILTERS` includes `awaiting_report`/`unknown`. `hasStatus(meta, filter)` matches `shownStatus(meta)` on projected rows. Feed cursor remains `(createdAt, threadId)`; child response metadata is keyed to the original window.

- [ ] Add red route/CLI tests for working parent (raw done), distinct queued and pending report, filtered page across newer nonmatches/ties, and sparse child page. Test that JSON retains raw status and both surfaces see the same statuses.
- [ ] `node_modules/.bin/vitest run tests/thread-lookup.test.ts tests/task-list-projection.test.ts` demonstrates expected failures.
- [ ] Select the conservative candidate scope on the authoritative Home and a broad one for remote evidence. Project batches at most 200 and match once. Preserve mirrors and child pagination semantics per spec. Update the Hub notice and help to use their actual respective semantics.
- [ ] Re-run targeted lookup, child pagination, mirrors and projection tests. Compare selective scan vs fully projected results and record materialized rows. Show diff before commit.
