# Team result exit — sub-thread visibility, a report exit, and heartbeat-extended deadlines

Date: 2026-11-29
Issues: #194, #237, #120, #219, #197, #121, #181, #156, #196
Status: approved in conversation (Q1/Q2/Q3 as recommended); implemented after independent review
Follows: `2026-11-29-team-result-closure-design.md` (which added `cafe report` and kept child→parent write-back as a non-goal)

## Intent

Round 36 closed the *manual* result loop (`cafe ask --delegate`, `cafe report`, MCP report,
`--parent` warning). Three user-visible gaps remain, and they share one cause: the Thread's
lifecycle is decided by timers and by "was `order/report` called", never by what actually
happened in the thread.

1. **The person sees only the delegation.** A front door replies "delegated to dev", the child
   finishes with the real answer, and the parent Thread's default view still shows one line.
   The child's conclusion exists only behind `cafe thread <parent> --children`. (#194)
2. **`awaiting_report` never ends.** A front door that writes the complete result as its final
   reply, *after* every child closed, is still projected `awaiting_report` forever, and the Web
   counts it as "in progress". A real Root had four Threads stuck for 46 h. (#237, #120, #219)
3. **An honest long task is killed by a timer.** The deadline is absolute from `order.createdAt`
   and a Barista that acks and heartbeats every 30 s is still failed at the deadline; the late
   reply is written but the Thread stays `failed`. (#181, #156)

## Decisions (approved)

- **D1 (#194) — same-Host only in this round.** When a linked child Thread reaches a terminal state,
  the Daemon that holds the parent appends one
  system event to the parent Thread: `subthread.closed { childThreadId, childOrderId, status,
  summary, lastReply? }`. It is a Thread event, **not** a reply and **not** a report: it does not
  enter `replies`, does not count as an answer, and cannot be mistaken for the Barista's words.
  **A child that runs on a different Host than the parent is NOT written back in this round** — the
  closing Daemon does not own the parent Thread and must not append to it. That case is covered by
  the D2 projection (the parent still leaves `awaiting_report` on its own final reply), and a cross-
  Host system event is deferred (see Rev 5). An escalation (`needsHuman`) is not a finished child
  and writes nothing.
- **D2 (#237/#120/#219).** A parent Order counts as *reported* when either
  (a) `order.reported` exists for it (unchanged), or
  (b) its **final reply is later than every linked child's `closedAt`**. Timestamp evidence, not
  guessed content: the front door answered after all the work was visible in the thread.
  `awaiting_report` then means exactly "delegated work finished, and nothing conclusive was said
  afterwards" — a real, fixable state rather than a permanent one.
  - A follow-up that has no linked child of its own keeps the thread-scoped projection instead of
    returning `undefined` (#219): the latest turn answers the question, the task state stays
    visible.
  - `awaiting_report` leaves the Web's **active** bucket and gets its own "needs report" bucket
    (#237). No new `TaskStatus` value and no timeout timer: fewer moving parts, and the state is
    explained by the copy rather than by an invisible clock.
- **D3 (#181/#156).** Deadlines measure **progress**, not wall clock:
  - ack and heartbeat refresh an *idle* deadline (`deadlineIdleMs`, default = the current
    `unicastDeadlineMs`), so a live Barista is never failed for being slow;
  - an absolute *hard* cap (`deadlineHardMs`, default 2 h) still bounds a leaked Order;
  - `order.failed.reason` distinguishes `deadline_idle` ("no progress") from `deadline_hard`
    ("progress, but past the hard cap"). `order.declined.reason` for `collect: all` keeps
    `deadline` and the `skipped` flag.
  - `--wait-timeout` stays a client-side wait; `--timeout` **does** cancel the Order (unchanged).

## Non-goals

- No implicit final answer and no synthesized reply on the parent (D1 is a system event).
- No `unreported` status, no scheduler that downgrades on time.
- No change to routing, to the wire `body`, or to `history`.
- No cross-Host parent write-back beyond what already exists (a child on another Host closes
  through its own Daemon, which writes to the parent Thread it holds).

## Design

### 1. `subthread.closed` (D1)

Protocol (`packages/protocol/src/index.ts`):

```ts
z.object({
  type: z.literal("subthread.closed"),
  childThreadId: z.string(),
  childOrderId: z.string().optional(),
  status: z.enum(["done", "failed", "cancelled"]),
  summary: z.string(),
  /** The child's final reply text, clipped; absent when the child closed without one. */
  lastReply: z.object({ agentId: z.string(), address: z.string().optional(), text: z.string() }).optional(),
}),
```

Daemon: in `close(t, status)` (the single terminal path), after the child's own `order.closed` is
written, if `t.order.parentThreadId` is set and the parent Thread is held here, emit the event on
the parent Thread. Deduplicate by `(childThreadId, childOrderId)` with `findLastEvent` so a replay
or recovery does not append twice. The parent's `lastActivityAt` moves.

Client/Web/CLI: rendered as one step line ("子任务 … 已完成：…"), never as a reply; the CLI's
default `cafe thread <parent>` shows it. The Thread card's "replies" count is unchanged.

### 2. Projection exit (D2)

`projectTaskStatus` / `projectThreadTaskStatus` gain one predicate:

```ts
const reportedAfterWork =
  parent.reportedOrderId === parent.orderId ||
  (parent.finalReplyAt !== undefined &&
    linked.length > 0 &&
    linked.every((c) => c.closedAt !== undefined && c.closedAt < parent.finalReplyAt!));
```

`ThreadMeta.finalReplyAt` is the `at` of the parent Order's last visible final reply, written by
`updateMeta` the same way `reportedOrderId` is. `awaiting_report` is returned only when this is
false. A partial child view still never yields `done` (unchanged).

`projectThreadTaskStatus`: when `latest` is empty and the parent has `finalReplyAt` (or a report),
project from the whole-thread aggregate instead of returning `undefined` (#219).

Web: `bucketOf` returns a new `"needs_report"` bucket for `awaiting_report`; the Feed filter adds
"待汇报"; `outcome()` says "子任务已完成，前门未汇报" only when that is true, and adds "点开回复即可补报"
when the front door can still report.

### 3. Deadline refresh (D3)

`Tracking` gains `lastProgressAt`. `agentEvent` for `ack`/`heartbeat`/`replied` updates it and
re-arms `t.deadline` to `min(lastProgressAt + idleMs, createdAt + hardMs)`. `maybeClose` and
`targetFailed` are unchanged. `finishOnDeadline` chooses the reason from which bound fired:

- `now >= createdAt + hardMs` → `deadline_hard`
- otherwise → `deadline_idle`

New config keys `deadlineIdleMs` / `deadlineHardMs` (with the old `unicastDeadlineMs` as the
default for idle; `broadcastDeadlineMs` unchanged for multicast/broadcast; a notice keeps no
deadline semantics beyond its own close).

## Acceptance

- `tests/subthread-closed.test.ts`: a child close appends exactly one `subthread.closed` to the
  parent, with the child's last reply abbreviated; a replay does not duplicate it; parent replies
  and the answers count are unchanged.
- `tests/result-exit.test.ts`: parent final reply after all children closed → `done`; final reply
  before a child closed → `awaiting_report`; a follow-up with no child of its own keeps the
  thread-scoped status (#219); a partial view still never says `done`.
- `tests/web-task-status.test.ts`: `awaiting_report` is no longer `active`, appears under
  "needs report", and the outcome copy distinguishes "waiting" from "can still report".
- `tests/deadline-progress.test.ts`: a Barista that heartbeats past the idle window stays open
  until it replies; a silent one fails with `deadline_idle`; a heartbeating one fails at the hard
  cap with `deadline_hard`; an `ack` also refreshes.
- Existing suites stay green: `team-sessions`, `cross-turn-task-status`, `unicast-deadline`,
  `result-closure`, `escalate`, `notice-close`.
## Rev 3 — decisions taken while implementing D3

Correction: an earlier draft said `--timeout` never cancels the Order. It does (`cli/src/main.ts`
calls `cancelOrder`); `--wait-timeout` is the client-only one. The default idle window equals
`unicastDeadlineMs` and the hard cap is **6 h** (not 2 h), so the hard cap is strictly later than the
idle window and heartbeats genuinely extend the deadline up to it.

An explicit `deadlineMs` stays the caller's **absolute** bound (unchanged); only the **default**
unicast window becomes idle-based. `deadline` remains the reason for an explicit deadline and for a
`collect: all` skip; `deadline_idle` and `deadline_hard` are new. An Order whose target never acks is
still the ack failure (`no ack`), not a deadline. The default hard cap is 6 h, and an explicit
`deadlineMs` is still capped by it.

## Rev 5 — review findings and corrections

Two independent reviewers rejected the first implementation. All blocking findings were fixed:

1. **False `done` from an unrelated follow-up.** The timestamp rule compared the latest turn's
   `finalReplyAt` against every child in the thread. `projectThreadTaskStatus` now passes **only the
   latest turn's own children** to `taskReported`; the thread's earlier children still decide that a
   report is owed.
2. **D1 was same-Host only.** Documented honestly (above); a cross-Host child is covered by the
   projection, not by a system event. A cross-Host `subthread.closed` remains deferred.
3. **A clarification wrote a false "finished".** `noteChildClosed` returns early for `needsHuman`.
4. **A broadcast's deadline was replaced by the unicast idle window.** `armDeadline` keeps
   `broadcastDeadlineMs` for a non-unicast default, and a notice keeps a real timer.
5. **Restart could compute an expired idle deadline.** Recovery treats a still-acked target as
   having progressed at restart, and the heartbeat lease still catches a dead one.
6. **`subthread.closed` had no authority check.** It is now rejected from any peer; only the
   parent-Thread-owning Daemon writes it locally.
7. **The #121 follow-up relaxation skipped roster and observer filters.** A member removed from an
   authoritative roster and an observer are excluded again.
8. **Spec/code default mismatch and the `--timeout` claim** are corrected in Rev 3.

## Rev 4 — how D1 landed, and the safety boundary

`subthread.closed` is written only by a Daemon that **holds the parent Thread** (`parent.from.host ===
this.host`) and only after the child's own `order.closed`. A child that ran on another Host is not
written to a Thread this Host does not own; that case is covered by the D2 projection instead. The
event has no `agentId` and is not a reply or a report, and `recordEvent`'s "no events after close"
guard explicitly allows it (a parent Thread is normally already closed when a child finishes).
Deduplicated by `(childThreadId)` via a backwards scan before writing.

One correction found while implementing: `meta.finalReplyAt` is Thread-scoped (latest turn), so the
exact-Order projection (`cafe wait --order`, `/result?orderId=`) reads that Order's own last final
reply from the journal instead of borrowing the Thread's.
