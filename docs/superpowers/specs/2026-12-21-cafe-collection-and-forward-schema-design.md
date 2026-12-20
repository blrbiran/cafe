# Fan-out answers without a collection policy; a schema that only moves forward

Round 170 · status: rev.2. The independent review (§7) found 2 CRITICAL and 6 IMPORTANT; all adopted. Where §7 differs from §2, §7 wins. Issues: #332 (deferred), #471 (open, P3). Owner rulings of Round 169 apply: one release per network, old versions unsupported, testers run `main` from Git.

## 1. Why

### 1.1 What the user actually hits (#332)

A question goes to two members (`--collect any`, the default for a broadcast or shared-body fan-out). Both acknowledge. The first answers; 2 s later (`graceMs`) the grace timer fires and today's default path:

1. emits `order.declined {skipped:true, reason:"skipped: another Barista answered first"}` for **every** unfinished target, including one that acknowledged and is working (`order-core.ts:369-383`, `isPendingTarget` = pending or acked). The CLI prints "… X was skipped"; the Web pill says "silent (deadline)" / "截止沉默". Both are false: X is working.
2. closes the Order `done`. X is not interrupted. X's late final is accepted by `agentEvent` (finals are allowed after close).
3. What happens to that late final depends on the network mode:
   - plaintext / no `eventHostId`: it lands in `meta.replies` with `late: true`, `cafe thread` and the Web show it (proved by `tests/routing-grace.test.ts:397`).
   - **TLS network mode (the default for an encrypted network):** an agent final carrying `assignmentId` + `eventHostId` is stamped `awaitingOwner` (`daemon.ts:7327`). Only the owner's `order.final-accepted` makes it visible (`orderReplyView` hides `awaitingOwner`). `acceptAgentFinal` runs only for a tracked, *open* Order (`daemon.ts:7503`, `:7577`), and tracking is deleted at close. **The late answer is stored but never shown anywhere, and never counted as answered.**

So the visible defects are a false label and, on TLS networks, a lost answer.

### 1.2 The fix that was built and never shipped

`local-collection-v1` (spec 2026-12-12 multicast collection) keeps the Order open until every acknowledged target finishes or the deadline passes, and refuses finals after that. It needs a negotiated request field, a persisted route policy, an owner admission fence, a schema-13 fence so an older release cannot open the database, recovery of policy Orders, and a native launchd rollback drill (`scripts/check-managed-collection.ts`) before it may be enabled. It is off: `DaemonOptions.localCollection` defaults to false and nothing sets it, so the drill cannot run (#471) and no Home holds a policy event.

Its central trade-off is also wrong for `any`: a blocking `cafe ask --collect any` can wait until the deadline for a slow member (the CLI even warns "Cafe may keep waiting… until the deadline"). A caller who wants every answer already has `--collect all`.

### 1.3 If this had been designed from the start

- `any` means "answer me fast": the caller's wait ends at the first answer plus grace. `all` means "wait for everyone".
- Nobody who is working is called skipped. Only a target that never acknowledged is "no receipt".
- An answer that arrives after the question closed is still an answer: it is shown, marked late, and counted, the same way in every network mode.
- No schema fence, no negotiated policy, no drill.

### 1.4 Schema fences (owner question from Round 169)

Levels 13 and 14 have no DDL. They are lazy fences (13 when a policy commits, 14 at the first task stop or withdrawal) so that `cafe update rollback` can run the *previous binary on the live database* until a feature is first used. That one goal costs: two ceilings (`OPEN_SCHEMA_VERSION` 12 vs `SCHEMA_VERSION` 14), PRAGMA reads/writes inside event transactions, a second compatibility check under the writer lease (a fence could be committed during shutdown), a refused-fallback path that must bring a stopped launchd candidate back online with a "witness" (`update-managed-recovery.ts`, `startIdleLaunchd`), and a 7-case test matrix. Under "old versions unsupported", a schema that only moves forward is the natural design; rollback across a schema change uses the backup the updater already takes.

## 2. Design

### A. Grace releases acknowledged targets instead of skipping them

`order-core.ts`, timer `grace` (the only grace semantics after the policy goes):

- `pending` target (never acknowledged): unchanged: clear its timers, phase `done`, emit `order.declined {skipped:true, unavailable:true, reason:"skipped: another Barista answered first"}`.
- `acked` target: clear its timers, phase `done`, **emit nothing**. The journal already holds its `order.acked`; the close that follows is the record that the question ended.
- then `settle` (closes `done`, since `replied` is true).

Consequences:
- `meta.targetStates` keeps `acked` for that target until its answer arrives (A3 below turns it into `replied`).
- CLI `cafe ask` / `cafe wait` (follow): at `order.closed`, for each target whose last state in this turn is `acked` (acknowledged, no final, no decline/failure), print one line: `… <address> was still working when this question closed; its answer will be added to the Thread (cafe thread <id>)`. Derived from events in follow, nothing new on the wire. `--json` gets `stillWorking: [address…]` in the result.
- Web: a target pill in state `acked` on a closed turn reads `still working` / `仍在处理` instead of `accepted` / `已接收`. Derived from `meta.closedAt` + state; one place (`Conversation.tsx` target pills).
- Replay: a closed Order is closed in the journal; the absence of per-target events does not change any fold.

A1. Deadline behaviour is unchanged (acked targets at the deadline still time out as today).
A2. `collect: all` is unchanged (no grace).
A3. `thread-state.ts`: a final for the *current* Order (`env.orderId === meta.orderId`) sets the target state to `replied` even after close (today it is skipped when `closedAt` is set, which would leave `acked` forever). A late reply to an earlier Order of the Thread does not touch this turn's states.

### B. One rule for late finals: a delivered target's final is always accepted

Rule: a final answer from a target that was delivered the Order (valid assignment evidence) is accepted by the Order's owner whether the Order is open or closed. After close it is marked late (existing `late: true` in `meta.replies`).

- `acceptAgentFinal(env, t?)` runs for every recorded `order.replied` with `final && awaitingOwner && !auditOnly && assignmentId` on an Order this Host owns (`order.from.host === this.host`; the Order comes from tracking or `findParentOrder`):
  - open (tracked, `status === "open"`): unchanged (target not already `done`, assignment evidence present).
  - closed or untracked: accept unless the journal already holds an `order.final-accepted` for this `(orderId, agentId)` or the assignment evidence is missing. That read happens only for a late final (rare); there is no new index.
- `allowsEventAfterClose` (`event-preparation.ts`): `order.final-accepted` after close is allowed when written by the Host that wrote the close (`eventHostId !== undefined && close.eventHostId === eventHostId`). The `authenticatedReplay` and `at <= close.at` conditions existed for the policy's admission fence and go.
- Recovery (`recover()` replay of `awaitingOwner` finals) calls the same function.
- `recordOutcome(..., "answered")` follows from `order.final-accepted` as today, so routing hints count the late answer in both modes.

Plaintext mode already behaves this way (no `awaitingOwner`); B makes TLS match it.

### C. Delete the local collection policy

Everything that exists only for the policy goes (the plan lists files and lines). Summary:
- protocol: `CollectionPolicy`, `collectionPolicy` on `order.created`/`order.routed`/`order.replaced`, `CreateOrderParams.collection`; `eventRoute` loses the policy parse.
- daemon: `localCollection` option and health field, `LOCAL_COLLECTION_POLICY`, `localCollectionPolicy`, `recordedCollectionPolicy`, `collectionCanReceive`, `advanceCollection`, `collectionGraceAt`/`dueCollectionCutoff`, every `if (policy)` / `collectionPolicy` branch in `dispatch`, `deliver`, `canDeliverLocal`, `agentEvent`, `recordEvent`, `acceptAgentFinal`, `replyAs`, `assignmentIsActive`, `recover`, `createOrderInner`, `carryRoute`, `commitCaughtUpClarification`; the order-core and shell branches; the schema-13 fence write in `insertEventRow`.
- CLI: the `collection` request field, the `collectionPolicy` response handling and warning.
- scripts: `check-managed-collection.ts`, `managed-collection-shutdown.ts`, `check-collection-recovery.ts`, `check-task-control-predecessor.mjs` (fence floors 12/13); `check-clarification-inbox-index.ts` loses its fence step (already broken: asserts 14 after writing 13).
- tests: policy-only cases (routing-grace, schema-fence #332 block, journal-import fence case, caller-identity `collection` rows, `managed-collection-drill.test.ts`).
- docs: operations guides drop the local-collection sentences.

No data migration: no Home holds a policy event (the option was never settable).

### D. Schema moves forward only

- `Store` (daemon, `migrate: true`) ladders straight to `SCHEMA_VERSION` (14). Steps 13 and 14 are no-ops kept as numbers because Homes already exist at 14. `OPEN_SCHEMA_VERSION`, `LOCAL_COLLECTION_SCHEMA`, `TASK_STOP_SCHEMA` and `fencedTable()` go; `recordTaskStop`, `recordWithdrawn`, `queueWithdrawal` write their tables directly (the daemon creates them on open; `migrate:false` readers keep their `hasTable` guards).
- A database above `SCHEMA_VERSION` is still refused ("newer than this cafe").
- `schemaStatus()` keeps its shape; for the daemon `target` is `SCHEMA_VERSION`.
- First start of this release on a v12 Home records "migrated from v12".

### E. Update fallback never loses events, rollback is a static check

`applyUpdate` automatic fallback (candidate failed to start or failed health), with the candidate stopped and the writer lease held:
1. If the live database's schema ≤ the previous release's ceiling (`cafe schema-version` of that release): switch back and start it on the live database. No data lost. (Most releases change no schema.)
2. ~~Restore the backup when the events log is unchanged~~ — dropped in rev.2 (§7 C1).
3. Else: do not switch; the candidate stays current and the report names `backups/<to>-pre-update` (restoring it by hand loses what was written since).

Manual `cafe update rollback`: one static check before anything is stopped: the target release's ceiling ≥ the live schema, else refuse and name the compatible backup (as today). No second check under the lease (no lazy fence can change the schema while the daemon runs).

Removed: `update-managed-recovery.ts` (witness, `restoreOnline`), `SchemaTooNew` handling in the catch path, the second `assertReleaseCanOpen`, `startIdleLaunchd` / `launchdIdle` in `service-job.ts`, the managed fence test matrix.

### F. Protocol 9

B changes what a peer sees (an owner's `order.final-accepted` after `order.closed`); C removes fields. Protocol becomes 9. CLI auto-restart (#472) applies on the owner's and tester's machines after `git pull`.

## 3. Costs

- `cafe ask --collect any` does not wait for a slow acknowledged member; it says that member is still working and where the answer will appear. (`--collect all` waits.)
- A manual rollback across a schema change is refused instead of running the old binary; the automatic fallback restores the backup only when no event was recorded since.
- A future need for a managed native rollback drill would have to be rebuilt (the deleted scripts are in git history).

## 4. Tests

- order-core: grace with one acked and one pending target: one skip event (pending only), close `done`, acked target phase `done` without an event.
- daemon (plaintext and TLS network): two members, fast and slow; slow acks then answers after grace: no skip event for slow; Order `done`; the late answer is visible (`meta.replies` with `late`, `orderReplyView` via `order.final-accepted` in TLS); `targetStates` slow → `replied`; hints count it answered; no second `final-accepted` on a duplicate final.
- CLI follow: the "still working" line and `stillWorking` JSON field.
- Web: pill text for acked on a closed turn (unit on the label helper).
- store: fresh and v12 Homes open at 14; above-ceiling refused; task stop/withdrawal on a Home without the tables.
- update: fallback case 1 (schema compatible, live DB kept), case 2 (schema raised, no events → backup restored, disk back to old schema), case 3 (events recorded → candidate kept and restarted, report names the backup); manual rollback refused across a schema raise.
- gates: full regression, multi-Host stress (replication of a late `final-accepted`), page gate, `gate:release` (its upgrade step now migrates 12 → 14 on start).

## 5. Ledger

- #332 → fixed (by A+B; policy deleted).
- #471 → not needed (the gate it describes is deleted with the policy).

## 7. Independent review (rev.1 → rev.2) and what was built

- **C1 adopted: no automatic backup restore.** "Events unchanged" (kv `logId` + `MAX(rowid)`) does not prove a restore loses nothing: a Thread deletion, retention, principals a Connector writes through a `migrate:false` Store, state maps and kv all change without new events (`scripts/check-clarification-inbox-index.ts` already proves the watermark survives a delete), and a `migrate:false` process can hold the WAL during a file swap. E has two cases: the previous release can open the schema → switch back and start it; otherwise the candidate stays current as its start left it, and the report names `backups/<to>-pre-update` for a person to decide.
- **C2 adopted as analysed.** `acceptAgentFinal` runs from `consumeRecordedEvent` synchronously after the reply's write; both writes join the same `store.group`, which commits once in a microtask, so the reply and its acceptance commit together. The only exception is a write issued while the group's after-commit queue drains (autocommit, one statement each); a late agent final does not arrive on that path (it comes from an RPC handler or a link receive). No partial index or startup sweep.
- **I1/I2 adopted: one projection.** `thread-state.ts` turns `acked` into a new TargetState `unanswered` on an `order.closed` with status `done` only (a cancel or task stop does not). Wording is historical ("had not answered when this closed; if it answers, the answer is added"), never "still working". CLI follow reads the Thread's `targetStates` (`--json`: `unanswered`), the Web labels the state, `cafe thread` prints it.
- **I3 adopted.** pi `onThreadEvent`: a final (`orderReplyView(...).final`) for an Order in `awaitingReports` wakes the asker once, as "A later answer from …". pi words a grace skip as "had not picked up the question when it closed" instead of "declined". The close text itself is unchanged.
- **I4 adopted.** The `authenticatedReplay && at <= close.at` condition came from 4502c2dd (owner-event validation), not the policy. New rule: `order.final-accepted` after a close is allowed iff `eventHostId !== undefined && close.eventHostId === eventHostId` (the Host that closed it). Ingress identity and `missingAssignmentEvidence` still guard peers; agents cannot submit this event type.
- **I5 adopted: one predicate.** Owned here, `final && awaitingOwner && !auditOnly && assignmentId`, assignment evidence present, and no earlier `order.final-accepted` for `(orderId, agentId)` (new `OrderFacts.accepted`, indexed by `events_order_type_seq`). No phase test. Applies after cancelled, failed and replaced closes too, as plaintext always did; an operator override still wins through `auditOnly`.
- **I6 adopted.** A late final upgrades only `pending`/`acked`/`unanswered`/`skipped` to `replied`; `declined`/`failed`/`overridden` stay. Follow-ups keep going to those who answered before the close (`turnResponders` unchanged); a late answerer can be addressed by name.
- **M1 adopted.** Recovery calls `syncTimers` after leasing, so a replayed grace window is re-armed (fires at once if it ended during the restart).
- **M2 adopted.** `projectOrderResult` marks a final after the Order's close with `late: true`.
- **M3 known.** A task stop cannot reach a member still working after a grace close (its active Order was cleared at close); unchanged from before.
- **M4 adopted.** The rollback check runs before stopping and again under the writer lease, the second time reusing the probed ceiling (one file read).
- **M5–M7 confirmed.** The plain start path works for a stopped launchd job; `update-managed-recovery.ts`, `startIdleLaunchd` and `launchdIdle` are deleted. A release with ceiling 14 (e.g. Round 169) can still be rolled back to.

