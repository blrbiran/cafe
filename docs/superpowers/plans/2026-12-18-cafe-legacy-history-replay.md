# Plan: replaying legacy history from the Root (#376)

Spec: [rev.2](../specs/2026-12-18-cafe-legacy-history-replay-design.md). TDD; one commit per task; related tests per task, full suite and the multi-Host stress gate before merge (the replication receive path changes).

## Task 1: refusals named in health (§3.4)

- `daemon.ts` `applyReceived`: one `noteRejection(env, code, message, peer)`, called on the returned and the thrown refusal paths. It keeps a ring of 20 and skips `tombstoned`, `orphan` and `orphan_expired`.
- `replicationHealth()` adds `recentRejections`.
- Test: a refused received event appears with its Thread, event, code and message.

## Task 2: the Root-attested exemption (§3.1, §3.2)

- `writeRecordedEvent` computes `attested`: `opts.log?.mode === "fromRoot"`, `opts.from?.hostIdentity?.hostId === this.rootHostId`, `!env.eventHostId`, and this Host is not the Root.
- It passes `attested` to `missingAssignmentEvidence(env, attested)`, which passes it on to `missingOwnerEvidence`.
- `missingOwnerEvidence` when attested:
  - Shape checks stay.
  - For a creation, `sameCreation(previous, env)` decides between consume and `StorageConflict("event_conflict")`. The consume outcome is returned to `writeRecordedEvent` before the append, as `{ kind: "consumed" }` through a marker.
  - When the transition's Order has no creation, refuse with `bad_identity` and the message "no creation of this Order here".
  - The `isRecordedOwner` refusal is skipped.
- `missingAssignmentEvidence` when attested: skip the assignment and delivery lookups. The `subthread.closed` throw does not apply to these rows (they are legacy).
- `sameCreation` lives in `domain/assignment-evidence.ts`:
  - **Synthetic shape:** `${orderId}:created` with no `eventHostId`. Compare `orderId`, `threadId`, `from.host` and `createdAt`.
  - **Otherwise:** compare `event.order` with `canonicalJson`.
- Tests are spec §5 items 1–4 and 6, through `applyReceived` with a fake authenticated uplink in log mode `fromRoot`.

## Task 3: `subthread.closed` from the parent owner (§3.3)

- Replace the unconditional throw: require the Order's creation (otherwise return missing `{kind:"order"}`) and `isRecordedOwner(env, creation)`.
- Tests: an event from the owner is accepted over a link; one from another Host is refused.

## Task 4: one replay after the upgrade (§3.5)

- On start, a child with no kv mark `legacyReplay376` resets its `fromRoot` receive position to 0, then sets the mark.
- The reset uses the receiver's existing position store; the details are found in `links/receiver.ts`.
- Test: a child whose position is past refused rows gets them back after a restart, and the reset runs only once.

## Task 5: docs and gates

- Update the handoff and the network guide if it changes anything user-visible (health field).
- Run the full suite, then `npm run test:stress` against the merge base.
