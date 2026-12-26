# One piece of work, one child Thread

Round 197 · issues #559, #560, #561, #565 · owner decisions Q173, Q174, Q177

## Problem

A front door splits a request into pieces and gives each to a member in a child Thread. A retry, a fix after review or a hand-over to someone else is another round of the same piece. Today each round becomes a new child Thread, because `cafe_ask` refuses `delegate` together with `threadId`. That causes four of the open issues:

- **#565**: every failed round stays a failed Thread for ever, so `team status` says "7 failed" about work that was finished long ago.
- **#560**: a member who takes over does not see what the previous member answered. The new child is empty, and even in the same Thread the team-channel filter removes other members' answers.
- **#561**: nobody can say who owns a piece, which round it is in, or what happened in the earlier rounds.
- **#559**: the front door may work on one goal only, although two members with their own directories could work side by side.

The daemon already lets a follow-up stay linked to its parent. Checked with an isolated daemon: `dev` fails, the front door asks again in the same Thread with `to: dev2`; there is one child and the channel's failed count goes from 1 to 0. Two things are wrong there: the parent records only the first close, and `dev2` does not see the earlier answers.

## Rules

1. **A child Thread is one piece of work. A round is a turn in it.** Its current target is the owner, its turns are the rounds, its status is the status of the piece. No new fields.
2. **A round belongs to the parent Order it was handed out for.** A child stays under its parent Thread for ever. A later round may name a later Order of that same Thread (the person said "try again", which is a new turn of the parent). It never moves to an earlier Order or to another Thread.
3. **A child's conclusion is recorded once per round**, not once per Thread.
4. **A report covers the work handed out before it.** Work an agent hands out afterwards needs its own answer or report before the task reads as done. A round that a person asks for in the child itself does not: they read its answer there. It is not recorded on the parent and does not reopen the parent's report.
5. **Whoever works on a Thread sees the whole recent conversation**, whoever wrote it, including why a round ended without an answer.
6. **A member works on one piece at a time; pieces run side by side when their members are free.**

## Changes

### Protocol and state

- `subthread.closed` already carries `childOrderId`; it becomes the key. `noteChildClosed` skips when the same child Order is recorded already, and for a person's follow-up in the child. There is no column for it (a new one would never reach existing Homes), so it is read from the event, within the rows of that child.
- Every reader of the recorded closes follows: the reducer, `readOrderResultMarkers`, `childClosesByOrder`, `facts.childClosed` and the observer digest.
- `ThreadMeta.closedChildren` and `finalReplyChildren` hold child **Order** IDs. `taskReported()` looks up `child.orderId`. A row written before this has Thread IDs, which match nothing, so the existing time comparison decides. `readOrderResultMarkers` and `childClosesByOrder` return Order IDs too. The bound (64) stays.
- `taskReported()`: an explicit report counts unless a linked child's current round was handed out by an agent after it (`child.turnStartedAt > parent.reportedAt`). A child still open when the report was written does not void it; only new work does. `reportedAt` is written next to `reportedOrderId`, and an exact earlier Order takes it from its own journal rows. Without it (old rows) a report counts, as today.
- `thread-views.ts` turns the Root's answer into `done` only when this Home has a covering report the Root does not know yet. When the Root knows the report, its status stands.
- Writing a report: when an agent's round of that Order began after the last report, neither the "one report for a deferred result" rule nor the duplicate check applies. Without this a second report would be refused or dropped, and the task would wait for ever.
- The reducer sets `meta.parentOrderId` from a new turn when the parent Thread is the same.
- `createOrder` on an existing linked child: the parent Thread must match. A different `parentOrderId` is accepted when it is a later turn of that Thread, and then it is the parent for every later check (cancelled parent, delivery, task membership). Otherwise `conflict`, with a next step. Without parent IDs: when the caller is working on a later Order of the parent Thread (`taskProvenance`, which the extension sends already and the daemon verifies), that Order is the parent; else the round keeps the parent of the previous one. The rule is in the daemon only.
- Who may do it: whoever received the parent Order the round belongs to (it could create a new child there anyway; this also covers a front door that came back with a new Agent ID), a previous recipient of the child (only without naming another parent Order), or the parent's human owner. `linkedParent()` accepts the author of the current round as well as the first one.
- The Root's cache of the parent's Home is keyed by the parent Order, read from the creation event itself, and `parentHost` is sent whenever the parent changes.
- `cascadeCancel` matches the exact parent Order only for direct children. Below that it follows every linked child: work from an earlier round of the same piece may still run.
- The task-stop view decides per Order, not per Thread, which rounds belong to the stopped task.
- The created Order's answer to the caller carries the effective `parentThreadId` and `parentOrderId`.
- An exact result of an earlier parent Order no longer lists a child that moved on to a later one. Its Thread still shows the conclusion recorded under it.

### History

- `forTarget()` no longer filters history in a team channel. A channel is a scope and not a privacy boundary (the playbook says so already). The cost: after `collect: all`, a follow-up to one member shows it what the others answered. Per-target text of a split question stays private, as before.
- With the filter gone history never differs per target, so `RelayRefItem.history` and the comparison behind it are removed. The protocol number goes from 13 to 14, because an older daemon would send or expect filtered history and would not record later rounds. A follow-up that is on its way to another machine during the upgrade itself can fail with a hash mismatch and has to be sent again; machines upgrade together and nobody else uses Cafe yet, so no second format is kept for it.
- `history()` adds one line to a question that ended without an answer and was not cancelled: who gave up, why, and whether they may have changed something. It states a fact; it does not say "do not do it". A result given as a report is shown too; without it the reader sees only "delegated". Reports and failures are read by the at most 12 Orders shown, not through the history index. Bounds stay: 12 entries, 1,500 characters each.

### pi and oh-my-pi tool

- `cafe_ask({ delegate: true, threadId })` hands out the next round. `to` is optional then: without it the Order goes to whoever had the piece. `escalate` and `broadcast` stay refused.
- The parent is the IDs in the call, else what the daemon decides (above). The binding for the wake comes from the daemon's answer.
- A follow-up (`threadId` without `delegate`) in a child this session handed out is a round too. Its close wakes the session with the parent IDs. Until now it left the task "waiting for its report" while nothing told the front door so.
- The binding records the child Order. Its close wakes once per Order, not once per Thread, and events of another Order in the Thread do not touch it. When another agent starts a round in the child, the binding follows it, so the front door hears of its end. A person's round changes nothing.
- A binding saved by an older version has no child Order; it is taken from the Orders the session waits for.
- The wake after a close offers both next steps: another round of this piece (`threadId`), or a different piece (`parentThreadId`, `parentOrderId`, `to`).

### CLI

- `cafe ask --delegate --thread <child> --parent-thread <parent>` hands out the next round under the parent's current Order; `--to` is optional. `cafe ask --thread <child>` keeps working and keeps the previous parent Order.

### What the front door is told

- One piece of work, one child. A retry, a fix or a hand-over continues it.
- A new, unrelated request starts now when a member who can change files (not marked read-only) has no unfinished piece from you. Otherwise it waits (`queue: true`). Each developer has one piece at a time. A tester or reviewer may be asked for several; Cafe queues them.
- State the base: the member starts from the current main branch unless the request says otherwise, and reports the commit it started from (#562).
- When two pieces that ran side by side are merged, have the merged result tested; each was tested alone.

### `team status`

- The totals of done and failed Threads go away. They never go down for work that was dropped, and they do not say what needs attention. Open work stays.

## Not doing

Priorities, automatic retries, requirement IDs, a task board, git operations by Cafe. A waiting request still starts only when all work under way is finished, not when one member becomes free.

## Tests

- Fail, then a round in the same child by another member: one child, two conclusions on the parent, failed count 0, the second member sees the first answer and the reason.
- Front door answers, then hands out another round of the same child: not done until it answers or reports again. The same after an explicit report. A report written while a child still ran stays valid.
- After a report: a person's follow-up in the child leaves the task done; a second report with the same words, or after a deferred result, is accepted once a new round was handed out.
- "Try again" as a new parent turn: the child moves to it, cancelling that turn cancels the child, moving back or to another Thread is refused. Cancelling reaches a grandchild that an earlier round left running; the stop of one task does not name the agents of another.
- The wake fires for each round, once, also after a reload of the session.
- Two Homes: the same projection on Root and child.
- The filter test is replaced: a member sees the others' answers; a split question's text still stays private.
- A paid run with a real front door: a failing first round is retried in the same child; two independent requests with two developers run side by side.
