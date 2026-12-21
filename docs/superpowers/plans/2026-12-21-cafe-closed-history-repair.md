# Closed Order history repair implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax.

**Goal** Restore provable missing legacy routing rows on upgraded children and name any observed rows that cannot be repaired.

**Architecture** Find candidate local Orders in bounded indexed pages. Check each against one complete `log/prior` response on the pinned Root uplink. Use one guarded Store append for historical rows and the existing persistent refusal store for failures.

**Tech stack** TypeScript, SQLite, Vitest, existing Cafe LogSender and LogReceiver.

**Spec** [Closed Order history repair](../specs/2026-12-21-cafe-closed-history-repair-design.md)

## Constraints

Protocol 10 and schema 14. One complete prior response. Current authenticated Root, original relevance checks and an existing unpruned Thread only. No live fold or publish on repair. Preserve log cursors and existing event rows. Work in the integration branch without commits.

## Review focus

- Compare close identity and content independently of the imported origin sequence.
- Consider cancellation and replacement as terminal evidence for the exact Order.
- Guard the write against stale uplinks and deletion after discovery.
- Preserve terminal state and targets across restart and subsequent reads.
- Persist deterministic refusals without rearming whole-link rereads.

## Task 1. Surface a rejected historical route

- [x] In `tests/legacy-history-replay.test.ts`, send a previously unheld Root-attested legacy route to a child holding its Order's close. Expect `closed_history` in health and an unchanged terminal state. Separately open the same Home again with an advanced cursor and expect the cursor to remain advanced and the refusal to persist.
- [x] Run `node_modules/.bin/vitest run tests/legacy-history-replay.test.ts`. Expected and observed RED: the route was silently consumed.
- [x] In `daemon.ts`, route this exact receive decision into the existing deterministic outcome. Add a named refusal code and exclude it from `ReplicationRefusals.modes()` while retaining its peer and event IDs. Keep the normal close helper, live ingress, and existing refusal retry behavior.
- [x] Run the legacy history and refusal tests. Both passed.

## Task 2. Verify and append below the cursor

- [x] In `tests/legacy-history-replay.test.ts`, use separately seeded disposable Root and child Homes with the same creation/close, an advanced cursor, and the old replay mark. Confirm a missing route at an occupied legacy origin sequence is appended at most once and the Order stays closed. Cover actual cancellation, after-close route, conflicting terminal, stale response, incomplete response, and a tombstone.
- [x] Run the new fixture before implementing the repair. Observed RED: both original route IDs stayed absent behind the advanced cursor.
- [x] In `store/log-scan.ts`, add a keyset page over the existing history index and exact Order/type facts. In `links/receiver.ts`, request one `log/prior` from a stable live uplink without moving the log cursor. In the history policy module, validate matching creation/close/cancel and strict source row order. In `daemon.ts`, recheck local evidence inside a transaction and append the original route with the existing Store path, excluding the runtime projector and publication path. Use a versioned child checkpoint. If the reviewed safety conditions cannot be demonstrated within the bounded slice, retain Task 1 and report evidence for the still-missing history.
- [x] Run the focused legacy history, replication, log, delivery recovery, Host event auth and Order facts suites. Observed 173 passing tests across 23 files. The one-page repair, cancellation, conflicting close, irrelevant Thread, tombstone, stale answer and diagnostics are covered in isolated Homes.
- [x] Repeat repository typecheck after parallel work is integrated. `npm run typecheck` exited 0. Real four-Order field verification remains pending.

## Final review follow-up

- [x] Normal paging takes priority over an outstanding background prior; its eventual response is stale. The regression first failed waiting for the normal page, then passed.
- [x] Retain earlier validation refusal categories and check current local eligibility before either kind of diagnostic. The refusal regression first failed because `closed_history` overwrote `bad_assignment`; it now passes.
- [x] Reuse one indexed response per Thread, save the completed prefix on a transient failure, and keep inconclusive Order checks separate from known event refusals. The TLS fixture checks both same-Thread repairs share one request, later retry does not reread a completed diagnostic, and deletion during an outstanding prior leaves neither journal rows nor diagnostics.
- [x] After review changes, five focused suites (47 tests) and repository typecheck passed.
