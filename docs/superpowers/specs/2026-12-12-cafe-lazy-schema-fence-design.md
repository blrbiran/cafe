# Local collection release fence (#332)

Status: revised after independent review (Round 119). Baseline protocol 7, schema 12, `main` at Round 118.

## Problem

The negotiated local-collection policy is implemented and covered by isolated tests, but the
shipping daemon neither advertises nor honors `local-collection-v1`. The blocker is the downgrade
window: a protocol-7 predecessor accepts a late plaintext final for an already closed Order and
changes its historical result. Draining policy Orders first is not sufficient, because the old
writer can write after the drain. An updater-only flag does not cover a manual `cafe daemon run`.

The only refusal an old binary already honors is the schema check in `Store.initialize`: it throws
when `PRAGMA user_version` exceeds that release's ceiling. The check runs after SQLite opens the
file and sets `journal_mode = WAL`, but **before any event write, recovery or publish**. That is the
guarantee the fence needs, and it holds without a configuration, protocol or feature branch.

## Three distinct quantities

| Quantity | Value | Meaning |
| --- | --- | --- |
| `SCHEMA_VERSION` | 13 | Highest schema this release can open. `cafe schema-version`, the updater's target probe and the "newer than this cafe" refusal all use it. |
| `OPEN_SCHEMA_VERSION` | 12 | Ladder target for a normal daemon open. A Home that never used the policy stays at 12 and remains openable by older releases. |
| On-disk `user_version` | 12 or 13 | The daemon opens at 12. The new writer raises it to 13 when it inserts a qualified policy event. An old passive replica can have the marker while still at 12. |

`SHARED_SCHEMA_VERSION` (4) stays the target for `migrate:false` opens (Connector, CLI, fixtures).
A 13 database opened by a `migrate:false` Store is readable because the ceiling check passes; it runs
no step above 4. `/api/health.schema` keeps `version` = on-disk version and `target` = the ladder
target this open would use (12 for the daemon), so `{ version: 13, target: 12 }` is a legal, honest
state: the Home was fenced and nothing about it needs migrating.

13 is permanently a fence with **no DDL**. A future release that needs storage at 13 must use 14 and
must migrate from both 12 and 13; it must not add a `schemaV13()` that an existing 13 Home would
never rerun.

## Where the fence is written

`Store.insertEventRow` is the one place an event row is inserted (append and JSONL import both call
it). Raise `user_version` to exactly 13 inside the same SQLite transaction, immediately after a
qualifying row is inserted and only when the current version is below 13. Covering
`insertEventRow` closes the import path (`importPage`), which does not go through `appendEvent`.

A qualified policy event has a route (`order.created`, `order.routed`, `order.replaced`) and a
valid `CollectionPolicy` marker, including a nonnegative integer `graceMs`. The Store and
policy consumers use the same `eventRoute()` interpretation. Event ingress remains responsible
for whether the sender can insert the row. Authenticated and plaintext mixed-version admission
must be verified before enabling the capability.

Rules that keep the fence honest:

- **Monotonic, fixed at 13.** The write is `if (version < 13) PRAGMA user_version = 13`, never
  `= SCHEMA_VERSION`, so a later ceiling bump does not silently move already-fenced Homes.
- **Same commit.** The pragma rides the savepoint/transaction that inserts the row. A savepoint
  rollback, a whole-transaction rollback, or a failed group `COMMIT` reverts row and version
  together and the existing fail-stop path applies. No new COMMIT and no after-commit action.
- **No replay bump.** Duplicate event IDs, held rows, poison skips, staged pending events and
  live-only heartbeats do not insert a row and therefore do not bump.
- **Legacy rows already stored at 12.** A JSONL import or log replay of a policy row that is
  already present is a duplicate and does not bump. This is deliberate: those Homes were written
  by a predecessor that never honored the policy, so they never committed the semantics the fence
  protects. See "Replicas" for what that means for ownership.

A disk-write failure while bumping is a storage failure: it must fail the transaction (the
existing retry/fail-stop path), never be swallowed as a poison skip. `appendEvent`'s duplicate and
conflict paths are unchanged.

## Replicas and ownership

The fence binds the **writer of a Home that ran this release and committed a qualified policy
event**. Consequences, stated honestly:

- A passive replica (a child that receives the marker from an owner) also bumps when the new
  release applies it, because `appendEvent` is its insertion path.
- A passive replica at schema 12 that already stored the marker under a predecessor only has a
  copy of the policy row. Stable duplicate replay does not fence that database. First-release
  backup and restore are limited to an owner snapshot, preserving the schema and operator key.
  Promoting an old peer's snapshot to an owner is outside the release contract. Such a copy is
  not a protected owner backup.
- The first release still limits delivery to explicit, negotiated `any` on a standalone daemon or
  the Root, with ≥2 exact locally bound assignments, shared body and no Root relay. The fence
  protects a Home; it does not widen the delivery scope. Cross-Host delivery stays under the
  existing release hold.

## Rollback preflight

`applyUpdate`'s automatic fallback and `rollbackLocked` currently disagree: the explicit path reads
the schema before switching, the automatic path switches `current` back first and only then
discovers that the old release cannot open the database.

Extract one decision helper used by both:

```
assertReleaseCanOpen(home, releaseDir) -> { schema: number, target: number }
  throws schema_unknown when PRAGMA user_version or the target probe fails;
  throws schema_too_new (with the verified backup, when one exists) when target < schema.
```

The **final** check must run with the writer quiescent, because `waitHealthy` can fail on a
non-fatal endpoint while the new daemon still holds the lease and could commit a policy event:

1. Stop the daemon (the existing drain + `/api/shutdown` + lease wait). For a service-managed
   Home, stop the unit as well, so launchd/systemd cannot restart the candidate behind us.
2. Acquire the Home writer lease for the maintenance operation (`waitDaemonLeaseFree` only proves
   the lease is free at that instant; the lock must be held through the check and the `current`
   switch). Manual `cafe daemon run` is excluded by the same lease.
3. Re-read the on-disk schema and the staged release's `cafe schema-version`, then switch.

On refusal the command must not switch and must not start the old release. It reports the schema
error, the attempted release, the verified backup path (or that none is verified), and the actual
service/process state. `switched` keeps its existing meaning (a switch away from the previous
release did happen): an automatic fallback that refuses returns `switched: true, rolledBack:
false`, preserves the primary health failure, leaves `update.json.current` equal to the release
`current` points at, clears `pending`, and keeps the previous `lastGood`. `startRelease`'s own
partial failure (symlink switched but the service not retargeted or not running) is reported as
today; the schema refusal is a separate, earlier outcome.

Forward `apply` keeps its protocol check; a manually supplied same-protocol older package is not
newly blocked by this slice. Its failure is the ordinary health-failure path.

A backup only counts as a downgrade path when it was verified openable by the target release
(`compatibleBackup`: the fixed pre-update directory, its `backup.json`, and a schema at or below
the target). A whole-database restore also discards writes made after the snapshot; the warning
says so.

## Enabling the feature

The marker is defined in `FEATURES`, but excluded from the production capability list until the
installed-package matrix passes. Focused tests enable advertisement on their isolated daemon.
Before enabling it by default, update the CLI help and README (English and 中文) to explain the
same-Host scope, waiting until the deadline, and the first-use schema boundary. The caller trusts
the policy actually returned in the creation response and never resubmits automatically.

## Acceptance

Source-level (vitest, isolated Home):

1. Three carriers (`order.created`, `order.routed`, `order.replaced`) each bump a 12 Home to 13;
   a malformed marker and an event without one do not.
2. JSONL import of a policy line bumps; re-import (duplicate) does not.
3. Savepoint rollback and a failed group `COMMIT` leave 12; a retry that commits leaves 13 once;
   no extra publish happens.
4. A live/page/prior replication apply bumps the receiver; a held duplicate does not.
5. `migrate:false` opens of 0/4/12/13 and a ceiling above 13 behave as stated; a fresh daemon Home
   opens at 12; a 13 Home opens without running any step.
6. `routing-grace` end-to-end: the acknowledged slow target answers after ≥3 grace intervals, both
   finals are accepted before the single close, the exact result shows both, and a late final
   after close is retained as audit evidence only.
7. CLI sends the marker only when `/api/health` advertises the feature; a Home without a policy
   event still serves legacy behavior.
8. Rollback: an on-disk schema newer than the fallback release refuses, does not switch, keeps the
   candidate current, clears `pending`, and reports the backup; an unprobeable target refuses.

Installed-binary evidence (separate, required before lifting the hold):

- Build the predecessor release from the commit before this work and the candidate from the
  working tree. Their `cafe schema-version` must print 12 and 13 in the updater's isolated probe.
- The predecessor starts a 12 Home and refuses a 13 Home both via `cafe daemon run` and through a
  real service start, writing no event.
- Managed update: a candidate that commits a policy event and then fails health cannot fall back
  (fallback refused, `current`/`update.json`/service/process/backup all consistent); a candidate
  that commits none falls back normally.
- Explicit rollback refuses a 13 Home and names the backup; restoring the verified backup lets the
  predecessor start.
- If any step cannot be run offline, record the gap; the hold stays until it is run.

## Source-version recovery probe

Run `node scripts/check-collection-recovery.ts <trusted schema-12 source checkout>` with dependencies installed in both checkouts. In private scratch Homes with loopback-only listeners, the candidate collects two answers and commits schema 13. A predecessor made relevant by a later turn replays the exact earlier policy and both replies at schema 12. The predecessor also opens a verified pre-policy database backup in a separate scratch Home. It accepts a report using the original Order owner's credential, rejects another credential, and has no record of the later Order. This covers the source-daemon comparison and restore path. Installed binaries under the native manager, including automatic fallback, remain a separate gate.

## Non-goals

- No protocol bump, no new table, no per-Order fence.
- No change to #392's protocol 8 / schema candidate; if it ships, it takes 14.
- No automatic conversion of existing Orders, no historical backfill of passive replicas.
