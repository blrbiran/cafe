# v4-15 rev.2 — Delegation continuation built on the late-report path (#120, #197)

Status: **rev.2 REJECTED by independent review** — do not implement. Rev.1 (§1–§9) is superseded. The review found rev.2's central continuation path cannot work; its findings are recorded in §7 below, which must be resolved before a rev.3. **rev.3 was also rejected (it proposed holding the parent Order open, which drops the heartbeat and risks an idle-deadline failure, and could not finalize a child-only wake). The current draft is [`v4-15-delegation-lifecycle-rev4.md`](v4-15-delegation-lifecycle-rev4.md).**

## 1. What actually breaks (confirmed on the current build)

A pi/omp orchestrator that delegates has two independent problems:

1. **Its turn auto-finals.** `finish()` submits the turn's last assistant text as
   `reply(text, true)`, so "I delegated X to dev" closes the parent Order immediately.
2. **Nothing wakes it when the child closes.** The child's accepted final *is* written to the
   delegating agent as `order.final-accepted` when the child is on the same Host (`acceptAgentFinal`,
   `daemon.ts`), but no client subscribes to the child's Thread, so no event reaches the front door.

The result is the observed `awaiting_report` parent with no report and a `rev` that is never woken.

## 2. Design choice: reuse the late report, do not hold the Order open (rev.1 §4 abandoned)

The late-report path already exists and is load-bearing: `cafe_reply` with
`reportThreadId`/`reportOrderId` and `cafe_reply({finalResult: true})` both write a report into the
original human Thread, and `projectTaskStatus` already treats a parent final *after* every child
closed as reported (`taskReported`). rev.1 tried to hold the same Order open across child work; the
review found that requires a whole continuation state machine (active/suspended Orders, wake tokens,
reconnect reconciliation, generation checks) for a behaviour the report path already delivers.

This revision therefore keeps the **Order lifecycle unchanged** and specifies the two missing pieces:

### 2.1 Wake the delegator when its child closes (new)

- When the daemon records an accepted child final (`order.final-accepted`) or the child Order's
  terminal `order.closed`, it notifies every Agent that **created that child Order** (the child's
  `from.host`/`from.id`) if that Agent is a registered local or remote peer, with a single
  `thread/event` envelope for the child Thread. This is the same envelope an explicit subscriber
  already receives; the only change is that a delegator is subscribed to its child's Thread for the
  lifetime of the child Order.
- Subscription is **durable and re-established from the journal**: the daemon stores, for each open
  child Order it holds, `(childThreadId, creatorAgentId)`; on restart and reconnect it re-subscribes
  every open child to its creator, and replays the child's last accepted final if it was written
  while the creator was offline. A missed final is therefore not lost.
- Self-delivery is allowed here on purpose: `eligible()` keeps a delegator out of *routing* to its own
  child, but a **subscriber** is a different relation.

### 2.2 Teach the front door to report after it delegated (no new mechanism)

- The orchestrator playbook already says "If you already answered the original Order, use cafe_reply
  with reportThreadId and reportOrderId." The wake in §2.1 carries the child's exact
  `threadId`/`orderId`, so the playbook text is extended to name the concrete ids the wake provides
  ("the wake names childThreadId/childOrderId; when the work is done, report with
  `cafe_reply { text, reportThreadId: <parent thread>, reportOrderId: <parent order> }`").
- `cafe_reply({ finalResult: true })` on a **closed** parent must not fail hard: today it replies to
  the active Order. Once that Order is closed it must fall back to the report path with the same
  text (idempotent by text, already implemented). This is the one code change in the extension.

### 2.3 State machine (bounded)

- No suspended Order. `Working` keeps today's lifecycle.
- A "pending delegation" is only a **display projection**: the daemon can already derive
  `awaiting_report` from linked children (`projectThreadTaskStatus`). The Web and `cafe thread` show
  "delegated to dev (running)" from the same children they already load.
- A wake for a child that already closed is deduplicated by `(childOrderId, eventId)`; a wake for a
  parent whose Order is terminal still delivers the child final (the person and the front door both
  need it), but cannot reopen routing.

## 3. Non-goals (unchanged from rev.1)

No task DAG or retry policy; no second open Order per Thread; no cross-Host `subthread.closed`; Bridges
(`codex`/`claude`) are a separate turn model and stay out of scope (they submit via `cafe serve`).

## 4. Where the old design's blockers land here

- **B1 active/suspended ownership** — gone: there is no suspension.
- **B2 early-event registration order** — the child subscription is registered when the daemon first
  dispatches the child Order, before any event for it can be written, and replayed from the journal.
- **B3 reconnect reconciliation** — replaced by journal-backed re-subscription + last-accepted-final
  replay (§2.1), not `recentEvents`.
- **B4 parent `order.failed` vs whole Order** — the parent's terminal state is read from its journal
  `order.closed`, never inferred from a per-target `order.failed`.
- **B5 `subthread.closed` source** — the child's own `order.final-accepted`/`order.closed` is the
  source; `subthread.closed` stays a same-Host parent-only system event and is not relied on.
- **B6 interim vs deadline** — no change: interims do not extend the idle deadline.
- **B7 final ≠ projected `done`** — `taskReported` already requires a parent final after every child
  `closedAt`, or an explicit `order.reported`; partial child views still yield `awaiting_report`.
- **B8 every final path** — `finalResult:true` on a closed parent falls back to the report path; abort,
  decline and operator takeover keep their existing semantics (a decline is not a report).

## 5. Tests

- A front door delegates (explicit `to: dev`), its turn finals; the child closes; the front door
  receives the child's accepted final without polling. (pi extension, real event loop.)
- The front door is offline when the child closes; after reconnect it receives the missed final and
  its `awaiting_report` can become `done` by a report.
- `cafe_reply({ finalResult: true })` after the parent Order closed writes a report instead of
  throwing.
- Regression: a parent final *before* the child closes still projects `awaiting_report` (no false
  `done`); an explicit `order.reported` still projects `done`; a partial child view never projects
  `done`.
- Dedup: the same child final delivered twice wakes at most once.

## 7. Independent review of rev.2 (REJECTED)

Verdict: reject as written. Two blocking gaps, one conditional:

- **§2.2 cannot continue dev → rev.** `finish()` releases `current` before the auto-final, so when
  the child result arrives as a `cafe-reply` follow-up there is no active Order. `cafe_ask({delegate:
  true})` derives both parent IDs from `current` and is rejected without it; a bare `cafe_ask` creates
  unlinked work. The daemon already authorizes a fresh linked child from a verified recipient of the
  original parent (`daemon.ts` linked-child authorization), so a rev.3 must hand the continuation the
  **exact original parent IDs** and a Pi/OMP path to delegate against them. This is precisely the
  round-46 failure (rev was never dispatched), so it is the critical requirement, not an edge case.
- **§2.1's restart claim is unmet by scanning open children.** `recover()` walks open Threads and skips
  remote mirrors; a child that finished while its creator was offline is already outside that scan.
  There is no creator re-subscription or accepted-result replay to an Agent today. `order/resume-results`
  (which does re-check the requester against the creator) caps replay at 21 events and truncates finals
  to 1,500 chars, and Pi calls it only for in-memory `collect: all` asks. A rev.3 must specify which
  **closed** Orders stay replayable, how a reauthenticated creator recovers the child→parent context,
  and how a live/replay overlap is deduplicated — a final plus a close are two event IDs, so
  `(childOrderId, eventId)` dedup alone would wake twice.
- **§2.2's implicit `finalResult` fallback is unsafe.** After `finish()` clears `current`, the tool
  throws a plain `Error` before any RPC; if `current` still points at a closed Order, a final is
  journaled with tracking skipped and can stay invisible, and `order_open` comes from reporting *too
  early*, not from a closed Order. The fallback must not be inferred; keep the explicit
  `reportThreadId`/`reportOrderId` contract or define an exact parent binding.

Verified by the review (keep in any rev.3): the creator is already subscribed to its child Thread
while connected, cross-Host worker delivery reaches it, `acceptAgentFinal` is owner-Host-only and
accepts remote finals, and `projectTaskStatus` already has a `done` exit once the front door reports
after every child closed.

## 6. Open questions for the reviewer

1. Is subscribing the creator of every child Order to that child acceptable fan-out on a busy
   Root, or should it be limited to the immediate creator (depth 1)?
2. Does re-subscribing from the journal on every restart scale for a Host with many open children?
   Should it be capped and paged like `recover()`?
3. `finalResult:true` falling back to a report changes the meaning of a "final" reply after close —
   is `order_open` → report the right contract, or should the extension refuse and tell the agent to
   use `reportThreadId` explicitly?