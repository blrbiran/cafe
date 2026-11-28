# Cross-turn task status

## Problem

A parent Thread's delegated-work status is tied to one Order. After a follow-up
turn, the previous turn's linked children no longer match
`parentOrderId === parent.orderId` (`packages/protocol/src/index.ts:664`), so an
open delegated task disappears from `taskStatus` and the Thread looks finished.
The Web store makes it worse: for the same Order it keeps the last projected
`taskStatus` forever when a later payload omits the field
(`packages/web/src/store.ts:236-244`), so a Thread can show `awaiting_report`
long after the daemon stopped projecting it. The existing web tests encode both
behaviours (`tests/web-task-status.test.ts:64,101`).

## Intended behavior

- **Work is Thread-scoped; reports are Order-scoped.** `taskStatus` answers "is
  delegated work from this Thread still running, or is the latest turn waiting
  for its front-door report?"
- **Open linked work keeps `working`.** Linked children are those with
  `parentThreadId === parent.threadId` and an answered clarification
  (`turns > 1`) or no clarification. If any such child is `routing`,
  `delivering` or `working`, the Thread's status is `working`, whichever parent
  turn created it.
- **The latest turn decides report/done.** `latestOrderChildren` are linked
  children with `parentOrderId === parent.orderId`. When no linked child is open,
  the latest turn's own children decide `awaiting_report` versus `done` exactly
  as today. Terminal children from an earlier turn never produce
  `awaiting_report`; with no open linked child and no latest-turn child, the
  result is `undefined`.
- **A historical Order is exact.** `/api/threads/:id/result?orderId=…` and
  `cafe thread --order` describe that Order only. A historical Order does not
  become `working` because a later turn has an open child. Only a request for
  the Thread's latest Order uses the Thread-scoped projection.
- **Partial views never claim completion.** A partial child view with visible
  open work reports `working`; a partial view whose visible children are closed
  reports `unknown`, not `done`. Truncation at the store cap sets
  `childrenPartial` instead of silently dropping work.
- **Authoritative answers clear stale client state.** The Web store gives every
  merge a required source. A raw `thread/event` meta preserves the previous
  projection for the same Order; a complete projected response (snapshot, list,
  detail) clears it when the daemon reports no status; an incomplete projected
  response preserves it (or shows `unknown`). A different Order always clears.
  A snapshot and an opened detail merge into the Feed row instead of leaving a
  stale card.
- **A new turn refreshes the projection.** A parent `order.created` or
  `order.replaced` schedules a projected refresh when the Thread has known
  linked work, so `working` returns after a follow-up without waiting for a
  reconnect.
- **No new authority.** Child ownership, reporting authority and the
  `order/report` path are unchanged.

## Decisions and limitations

- `projectTaskStatus` keeps its exact-Order semantics for compatibility; a new
  `projectThreadTaskStatus` wrapper is used by the latest-Order list, detail and
  result paths. This is a smaller, safer diff than changing the exported
  function's default.
- The daemon queries thread-scoped children with the durable SQLite status
  (not the live in-memory status) and merges live activity time, mirroring
  `localTaskChildren`.
- `awaiting_report` is shown for the latest turn only. An earlier unreported
  Order remains visible in its child Thread and through the exact
  `/result?orderId=` query; a follow-up does not resurrect the old report gate.
- Cancelling the latest follow-up does not cancel an earlier turn's child (the
  cancel-cascade design is exact-parent only), so the Thread keeps reporting
  `working` until that child ends. This is deliberate and recorded.
- A mixed new-Leaf/old-Root pair receives the old Root's exact-Order statuses.
  The new projection is not advertised as a capability in this checkpoint; the
  old fallback is accepted and documented, not silently emulated.
- The dead `restoredTaskStatuses` fallback (never written) is removed.
- The Conversation linked-task card filter is out of scope; an answered
  clarification can still make the status `working` without a visible card.

## Approaches

- **Chosen:** query linked children by Thread, derive `working` from the open
  set and report state from the latest turn, then let the client distinguish raw
  from complete projected merges.
- Rejected: copying the previous turn's full projection onto the new Order. It
  would mislabel a plain follow-up as `awaiting_report`.
- Rejected: only fixing the client cache. The daemon would still report no
  status while a delegated child is running.
- Rejected: a durable "thread task status" field. It duplicates projections and
  drifts from the journal.

## Acceptance

Protocol:
- Follow-up with an open child from an earlier turn → `working`; the same child
  terminal → `undefined`; latest-turn children still decide
  `awaiting_report`; partial + visible open child → `working`; partial + visible
  closed child → `unknown`; partial + no visible children → `undefined`.
- An unanswered clarification is not delegated work; an answered continuation is.
- Exact mode ignores a child whose `parentOrderId` differs.

Daemon:
- Delegate in turn 1, ask a follow-up while the child runs: `/api/threads/:id`,
  `/api/threads`, `/api/snapshot` and `/api/search` all report `working`;
  `/result?orderId=<turn 2>` has no status; `/result?orderId=<turn 1>` stays
  exact.
- The child closes after the follow-up: the latest projection becomes
  `undefined`; the turn-1 exact result is unchanged.
- Root offline with a locally closed child → `unknown`/preserved, never `done`;
  a locally open child → `working`.
- Restart after a follow-up with an earlier open child still reports `working`.
- More than 200 children with the open child outside the display page →
  `working` plus `childrenPartial`.

Web:
- Complete projected same-order response without `taskStatus` clears; incomplete
  projected response preserves; raw event preserves; a different Order clears.
- A parent follow-up event triggers a projected refresh that restores `working`.
- A snapshot and an opened detail update the Feed row.

CLI:
- `cafe thread <id>` without `--order` after a follow-up reports `working`;
  `--order <older>` keeps the exact historical result.

Existing task-status, follow-up-outcome, clarification, team-session, escalate
and CLI tests stay green after rewriting only the two tests that encode
exact-order child linkage.
