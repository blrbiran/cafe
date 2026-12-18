# Cross-Home task stop and parent withdrawal (#410 remainder, #401 remote)

Status: rev.2, implemented in Round 151 (plan Tasks 1–6; tests `tests/cross-home-stop.test.ts`). Written 2026-12-18 after one independent review (approve with changes: 1 critical, 5 important, 7 minor; all folded in, see §6). Decisions by the user: stop forwarding with a remote admission fence (no transfer of control); the remote part of #401 by forwarding the owner's deletion fact. Extends the [task stop design](2026-12-18-cafe-task-stop-design.md) (rev.3, implemented in Round 150); its §5 stays normative except where §2 below lifts the cohort boundary.

## What the person needs

1. **Stop means stop on every machine.** After `cafe stop` (or the Web button) on the Home where the task started, work of that task created on another Home is cancelled there too, that Home starts nothing new of the task, and the stop status reports each other Home honestly: stopped, still stopping, or not confirmed (unreachable, or an older Cafe).
2. **A deleted parent cannot gain new children anywhere.** After the person deletes a finished Thread on the Home that created it, no Home accepts new linked work (delegation, linked follow-up, escalation) under its Orders, once that Home has heard of the deletion. Ordinary cross-Home delegation under a live parent keeps working.

Today both fail in the same way: Home B decides from its replicated copy, and nothing ever tells B that the owner stopped or deleted. `cascadeCancel` reports another Home's children as `notInThisDaemon` and leaves them running; a remote member's delegation under a stopped task is "legacy" (no `task`), so B admits it.

## Non-goals and anti-goals

- No transfer of control, no lock across Homes, no global dependency table, no second workflow executor (ledger #401 criterion 5; the 12-17 handoff design stays the later option).
- No online check against the parent's Home before every remote child: a Home that is offline would block every cross-Home delegation (ledger #401 forbids "refuse all cross-Host delegation" as the fix).
- A remote copy never becomes command authority: only the Home that owns a task can stop it, only the Home that created an Order can withdraw it.
- No new switch. The behaviour is the default.

## Design

### 1. Authority

- **Task stop.** The authority for task `T` is `T.host`, the Home that created the root Order. A forwarded stop is accepted only when its authenticated origin is `T.host`. `cafe stop` on any other Home keeps answering `owned_elsewhere` with the Home to use.
- **Withdrawal.** The authority for Order `O` is `O.from.host`. A forwarded withdrawal is accepted only from that Home, and is applied only against a copy whose `from.host` equals the origin (a record arriving before the copy is kept and checked when the copy is used).
- **Origin.** On a direct Host link the origin is the link's certificate-bound host (see §6: TLS only). On the Root↔child link the Root sets `origin` to the sending child's host; a child accepts `origin` only from its uplink, and a missing `origin` there means the Root itself. The Root never forwards an `origin` it received.

Both facts only remove work: a forged or replayed fact can at worst refuse work under the origin's own Orders, which the origin could cancel anyway.

### 2. Affiliation across Homes (lifts rev.3 §5 "Cohort boundary")

`affiliate(parent)` no longer requires `parent.from.host === this.host`:

- a parent carrying `task` passes it on, whoever created the parent;
- an unlinked parent without `task` (no `parentThreadId`, `escalate`, `needsHuman`, `clarificationRecipient`) is a root: `{threadId, orderId, host: parent.from.host}`;
- a linked parent without `task` still gives nothing (legacy).

The caller checks (delivery proof, linked-parent checks, `taskProvenance` proof) are unchanged; only the source of `task` widens. `taskAdmits`, `TaskStopControl.keyOf` and the extension's grants use the same rule on any copy: an Order's task key is `taskKey(order.task ?? order)`. Keys are ULID pairs, so the Home is not part of the key.

### 3. Forwarding a stop

**Involved Homes.** When the task Home (A) stops a task, the Homes it forwards to are: the Hosts of open Orders of the task that another Home created (`StopState.remote`), the Hosts of involved Agents that are not local, and every Home named by a remote report (below). The set only grows during a stop.

**Send.** A sends `task/stop-forward {task, requestedAt, operationId}` to each involved Home, over a direct link if one is up, otherwise through the Root (`to`). Sends are asynchronous; the stop RPC returns at once with the local view. Retries: when a status read finds a Home without a final report and the last attempt is ≥ 5 s old; when a link to that Home (or the uplink) comes up; and after a restart for every stop this Home originated that is not yet `remoteSettled`. A Home that answers "method not found" is recorded as `older` and is not retried until a link comes up again.

**Apply on the receiving Home (B).** In order:
1. verify the origin is `task.host` (else `not_task_owner`);
2. `recordTaskStop(key, {…, requestedBy: "host:<origin>", remote: true})` — the same row, table and writer floor as a local stop, created on demand;
3. if not yet applied: cancel every open Order of the task that B created (reason `task_stopped`) and cascade from each; push `task/stopped` to B's managed sessions holding grants of the task; mark applied;
4. reply with B's **report**: `{state, reasons, hosts}`, where `state`/`reasons` cover only B's own part (B's open Orders of the task, B's grants, B's outside Agents, B's restart watch), each reason tagged with `host: B`, and `hosts` lists the other Homes B saw work of the task on (its `StopState.remote` and non-local involved Agents), minus the origin and B.

B's stop row then drives B's admission exactly as a local stop does: create, replacement, answer, retry, dispatch and `order/start` all refuse the task. Recovery re-applies an unapplied row. A repeated forward is idempotent and returns the current report.

**Status on the task Home.** `TaskStopControl` keeps, per stop, the last report per involved Home (memory). The view:
- a Home whose report is `stopped` adds nothing — this overrides A's own mirror rows of that Home's Orders, which may lag;
- a Home whose report is `stopping` keeps the task **Stopping…** and lists its reasons;
- a Home with no report yet keeps it **Stopping…** within `STOP_CONFIRM_MS`; after that, or when unreachable, `older`, or reporting `unconfirmed`, it reads **Stop not confirmed** with `elsewhere {host}` plus the Home's own reasons.

When every involved Home has reported `stopped` and the local part is stopped, A marks the row `remoteSettled` (one durable write per stop), which ends startup retries.

### 4. Forwarding a withdrawal (#401)

**Recipients.** When `deleteThread` removes a Thread this Home created (not a mirror, not a set-aside copy), the recipients are the Hosts of every Agent any of its Orders was delivered to, other than this Home, read from the Thread's events before deletion.

**Outbox.** In the same transaction as the deletion, the Home writes one outbox row `{threadId, orderIds, hosts}` (state map `withdrawal_outbox`, created on demand). It sends `order/withdrawn {threadId, orderIds}` to each pending Host (direct link, else the Root), removes a Host when it acknowledges, and deletes the row when none remain. Resent when a link comes up and after a restart. A Host that answers "method not found" stays pending (it may upgrade); the outbox is small (one row per manual delete that reached another Home).

**Apply on the receiving Home.** Verify the origin; record `{host: origin, at}` per Order in state map `withdrawn_orders` (created on demand, same writer floor as a stop); keep a memory set. `assertLinkedParentAvailable` additionally refuses a parent whose withdrawal record names `parent.from.host`, with the same `unknown_parent`/expired wording as a local manual deletion. The receiving Home does not delete its copy and cancels nothing: the owner's delete already refused while known dependencies were open.

### 5. Storage and compatibility

- Two new state maps, `withdrawal_outbox` and `withdrawn_orders`, and two optional fields on `TaskStopRecord` (`remote`, `remoteSettled`). Every new table is created on demand in the transaction that first writes it, and readers treat a missing table as empty (Round 150 incident). Tests open an existing Home without the tables.
- The first withdrawal record raises the writer floor to 14 like a stop, so an older release cannot silently admit children of a withdrawn parent.
- Two Host↔Host methods (`task/stop-forward`, `order/withdrawn`); no protocol version bump. A Root of an older release cannot relay them: such a stop reads "not confirmed" for that Home, and the outbox keeps waiting.

## 6. Corrections from the rev.1 review (normative)

- **The Home is part of a stop's identity.** A forwarded row is keyed `host\0threadId\0orderId` with `host` = the authenticated origin; a local row keeps its key (host = this Home). Every match (`taskAdmits`, `keyOf`, `applyTaskStop`, recovery, `taskStopOf`) computes the key from the Order's own task host (`order.task?.host ?? order.from.host`). So a Home C that forwards a stop for A's task IDs records a row nobody's work matches, and A's real stop is never shadowed by "first row wins". Test: C forges a stop of A's task; B keeps admitting A's work, and A's later stop still applies.
- **Only enrolled Homes.** `task/stop-forward` and `order/withdrawn` are accepted only over links with a certificate identity (`peer.hostIdentity`): a direct link under TLS, the uplink from an enrolled Root, or (on the Root) a child with an enrolled certificate. Without TLS a Host name is self-declared and loopback sockets skip the token, so a plaintext network never accepts forwards; its stop status reads "not confirmed" for other Homes, as before this design. The Root is the trust anchor for `origin` on the Root↔child link, as it already is for `targetHostId` in assignment status.
- **Recipients of a withdrawal** are computed inside the delete transaction (`beforeDelete`, before the rows go): the distinct origin Hosts of the Thread's events, the target Hosts of its assignments, and the Root when this Home is a child, minus this Home. (`order.delivered` names only an Agent.)
- **Background retry.** Each pending forward (a stop not yet confirmed by a Home, an outbox Host) retries on its own with backoff from 5 s doubling to 5 min, besides status reads, link-up and restart. No human action is needed for delivery.
- **Route.** Through the Root while the uplink (or, on the Root, the child link) is up; otherwise open a direct link on demand (`link(host)`, as `deliverDirect`). "Method not found" from the Root means an older Root (retry later), not an older target.
- **Copies count on the receiving Home.** `TaskStopControl.keyOf` resolves any copy of the Order (not only Orders this Home created), so `order/start` on B refuses A's delegated Order after the forward.
- **Confirmations are durable.** The task Home stores the Homes that reported Stopped on the row (`confirmed: string[]`); the view ignores lagging copies from those Homes after a restart, and forwarding stops when every involved Home is confirmed.
- **The Root receiving** a forward whose `to` is itself applies it.
- **Re-check after the routing wait** covers every linked kind (delegation, linked follow-up, escalation), not only delegation.
- **Trust widening (§2), deliberately.** A child created under C's parent inherits the task C stamped; a legitimate stop of that task then cancels it. The effect is confined to work under C's own Orders; this replaces rev.3's "a replicated `task` is never trusted".
- **Growth.** Outbox Hosts are dropped when that Host is forgotten. Forwarded rows and withdrawal records are small and kept (like local stops); the page gate includes a Home holding a forwarded stop, since `taskAdmits` loses its empty fast path there.

## 7. Corrections from the code review (implemented)

- **Forwarding ends.** A Home's answer is final when it reports Stopped or "not confirmed" (an Agent there cannot confirm, which retrying cannot change), when it refuses forwards (`unknown_method` from an older release, `unauthorized` without enrolment), when it is forgotten, or a day after the stop. The durable `settled` flag then ends retries and restarts; a task with no other Home involved settles at once. The status keeps naming whatever is unconfirmed.
- **No startup cost for single-Home users.** Forwarding resumes only on enrolled (TLS) networks, on the Root after recovery and on a child at its first Root connection; settled rows are skipped.
- **Plaintext networks** queue and forward nothing (the receivers would refuse anyway).
- **A Home holding nothing of the task** answers Stopped without a durable row, so no writer floor and no slower admission there.
- **Withdrawals** carry every Order ID in chunks of 256; an outbox row lives at most a day; a refusing Host is dropped from it.
- **`operationId`** is limited to 200 characters at the stop, so every forward is deliverable.

## Residuals

- The window before a Home hears the fact: a remote Home that is unreachable at the stop keeps running and admitting until a link returns; the stop status says so. Stops are retried, never assumed.
- Work created on a Home that A cannot discover (no open copy, no involved Agent, not named by any report) is reached only when that Home is named later. Discovery is transitive through reports.
- A Root that deletes a mirror copy withdraws nothing; only the creator's delete counts.
- The Root does not fan a withdrawal out further. Round 152 checked the multi-hop case: a Home further down a delegation chain (it received a child of a child) holds no copy of the deleted parent, so linked work under it is already refused there (`unknown_parent`; `tests/cross-home-stop.test.ts`). A fan-out would add a relayed-origin outbox for no reachable case.

## Verification

Three TLS Homes (Root, owner, worker) in tests:
- Stop on the owner cancels an open Order the worker created under the task, refuses the worker member's next delegation (`task_stopped`) and its `order/start`, and the status goes from Stopping to Stopped with the worker's report. Negative control: without the forward, the worker's child stays open.
- The worker is offline at the stop: status reads not confirmed naming it; on reconnect the stop arrives and status becomes Stopped.
- Authority: a forward whose origin is not `task.host` is refused; a child's `origin` from a non-uplink peer is ignored.
- Withdrawal (the r169/r170 sequence): the owner deletes a finished parent; the worker refuses a linked child and a linked follow-up of it; a live parent on another Home still accepts cross-Home delegation (paired positive). Offline worker: refused after reconnect.
- Old Home: open a Home without the new tables; stop and withdrawal reads and first writes work; daemon starts.
- Existing task-stop, linked-routing and delete-protection suites stay green; page gate and multi-Host stress, since replication-adjacent paths change.
