# v4-15 — Delegation lifecycle: a front door that delegates keeps its answer open

**Status:** NOT implementation-ready. Independent review found blocking state-machine and recovery gaps; §9 supersedes conflicting claims in §§1–8. Do not implement this draft without resolving and independently reviewing those gaps.
**Depends on:** `v4-11-agent-teams.md`, `v4-13-team-sessions.md`, and the result projection in `packages/protocol` (`taskReported`, `projectTaskStatus`, `projectThreadTaskStatus`).
**Source:** dogfooding ledger #120, #197, #250; round-46 real teamlab reproduction on `7f5dcb6`.

## 1. Observed failure (not a theory)

Real teamlab run, three TUI members (`orch`, `dev`, `rev`), one human request:

```text
06:42:25  orch replied final=true  "waiting for dev, then I will assign rev"
06:42:25  parent Order closed done      ← the orchestrator's own turn ended
06:43:55  dev's child Order closed done  (90 s later)
06:43:55  subthread.closed appended to the parent Thread; orch was never woken again
```

Result: `rev` was never assigned, no summary was produced, and the parent Thread sits at
`taskStatus=awaiting_report`. The `cafe ask` caller was told "linked task still running", but the
Thread-level Order had already closed, so the two layers disagree.

Two independent defects combine:

1. **A delegating turn is auto-final.** `packages/pi-extension/src/index.ts` `finish()` submits the
   turn's last assistant text as `reply(text, true)` whenever a turn ends with an active Order. A
   front door that has just delegated work unavoidably ends its turn with "I delegated X", which
   closes the parent Order before the work exists.
2. **Nothing wakes the front door when the child finishes.** `subthread.closed` is a system event
   and `describeThreadEvent` returns `undefined` for it, so it never triggers a turn. The body of
   the child's answer is not delivered either (fixed separately in #250: `order.final-accepted` is
   now rendered; the raw `awaitingOwner` reply stays hidden).

## 2. Goal

A pi/omp front door that delegates should finish the *request*, not the *turn*:

- delegate to `dev` → its turn ends with an interim reply; the parent Order stays open;
- `dev` finishes → the front door gets one wake that carries `dev`'s result;
- the front door can delegate to `rev`, then write the final answer;
- the final answer closes the parent Order, reaches the original requester, and projects `done`;
- if the front door never comes back, the Order still ends: the daemon's existing ack/heartbeat and
  hard deadline bounds are the backstop.

## 3. Non-goals

- No task DAG, retry policy, merge workflow or planner in the daemon.
- No second open Order in one Thread (v4-11 invariant). The hold keeps the **same** Order open.
- No change to routing, channel, or roster semantics.
- No cross-Host system event on the parent (`subthread.closed` stays same-Host, v4-13 #194).
- Bridges (`cafe barista run --agent codex|claude`) are **not** covered in this batch; they have a
  different turn model. The spec records the gap so it is not mistaken for done.

## 4. Mechanism (extension-side hold)

All state is process-local in the extension; the wire protocol is unchanged.

### 4.1 Delegation registry

`Working` gains:

```ts
delegated: Map<string, { threadId: string; orderId: string; label: string; closed?: { status: string; text?: string } }>
```

`delegated` is keyed by the **child** threadId and only holds children created by
`cafe_ask({ delegate: true })` from the current Order during this Order's lifetime. A child created
without `delegate` (a plain `cafe_ask` with `parentThreadId`) is not held: the agent chose to fire
and forget.

### 4.2 End of a delegating turn

`finish(aborted)`:

1. If the turn was aborted, or the Order was declined/cancelled, behave as today.
2. If `delegated` has an child that is not closed:
   - send the turn's last text as an **interim** reply (`reply(text, false)`) and mark the parent
     Order as progressed (this is what a person sees: "delegated, waiting");
   - keep the parent `OrderHandle` and its heartbeat alive in a `held` slot;
   - do **not** call `reply(text, true)`.
3. Otherwise behave as today (final reply).

The interim reply also updates `lastProgressAt` on the daemon, so the idle deadline does not fire
while the child is running; the absolute hard cap still applies.

### 4.3 Child close wakes the front door

`onThreadEvent` for an `order.closed` (or `subthread.closed`) whose threadId is in a held slot:

- record the child's status and its final text (from the `order.final-accepted` / typed reply we now
  render, plus `subthread.closed.lastReply` when present);
- when every held child is closed, deliver **one** `cafe-followup` message to pi with every child's
  label, status and text, `triggerTurn: true`;
- clear the hold only after the wake turn produces a final reply (or the Order dies).

If several children close within a short window, one wake carries all of them (same coalescing
idea as #152). A wake is not an Order: the daemon's Order remains the original one, and the front
door's next `cafe_ask(delegate)` still links to it via `current`.

### 4.4 Ending the held Order

- Wake turn produces text and no open held child → `reply(text, true)`; the parent Order closes.
- Wake turn delegates again → interim reply, hold continues with the new child.
- Cancel (`onCancelled`), shutdown, or decline → release the hold, stop heartbeat, as today.
- Deadline/ack failure → the daemon already ends the Order; the extension drops the hold when
  `order.closed`/`order.failed` for the held Order arrives.

### 4.5 Re-delivery and restart

A held child that closes while the daemon socket is down is recovered on reconnect: the client's
`onThreadEvent` replays the buffered events (`recentEvents`), and the extension re-evaluates held
slots against them. No new durable state is introduced in this batch; a front door that *restarts*
loses the hold and the Order ends by deadline (documented limitation, not silent corruption).

## 5. Invariants to preserve

- One open Order per Thread (`thread_busy` unchanged).
- `order.final-accepted` remains the only "accepted" evidence; the hidden raw reply stays hidden.
- A held Order keeps heartbeating, so #181's idle deadline does not misfire.
- Cancelling a parent still cascades to linked children (#139); the hold must not resurrect a
  cancelled Order.
- The parent's task projection is unchanged; `done` still requires a report or a final reply later
  than every child close.

## 6. Acceptance

1. Extension test: front door delegates to `dev` (scripted child that finishes 200 ms later). The
   parent Order is **open** after the first turn, an interim reply was sent, and `dev`'s body was
   delivered in exactly one wake message.
2. Extension test: the wake turn delegates to `rev`, then writes a summary; the parent Order closes
   `done`, the requester receives the summary, and `taskReported` projects `done`.
3. Extension test: the front door never returns; the Order ends by the existing deadline and the
   worker stays healthy (no leak of the heartbeat timer after shutdown).
4. Extension test: cancel during the hold releases it and the Order ends `cancelled` (no late final).
5. `tests/team-sessions.test.ts` (or a new `delegation-hold.test.ts`) covers the two-step
   dev→rev→summary path against a scratch daemon; no model calls.
6. Regression: a turn that does **not** delegate still submits its final reply as today.

## 7. Risks and open questions

- **Stuck holds.** If a child never closes, the front door holds until the hard cap (default 6 h).
  That is the same bound as a slow ack today; acceptable, but the interim reply should say what it
  waits for so a person can cancel.
- **Multiple front doors.** Only the Agent that delegated holds; another agent in the same Thread
  is unaffected.
- **Bridges.** Out of scope; file a follow-up so the teamlab Codex/Claude path is not assumed fixed.
- **Wake cost.** One wake per settled child batch, not per event; bounded by the delegation count.

## 8. Alternatives considered

| Approach | Why not (now) |
|---|---|
| Daemon auto-creates a follow-up Order to the front door on child close | Turns a system event into an Order from the human; risks loops and changes routing/authority. Heavier than the observed need. |
| Projection-only: show `working` and never close the parent | Hides the symptom; the front door still never runs the next step. |
| Let the front door block inside one turn (`wait: true`) | Holds the tool call open; actual model cost and runtime behavior require measurement. |

## 9. Independent review: blockers and corrections

This draft is not an implementation plan. The following review findings supersede the statements above:

1. Specify an explicit state machine for active and suspended Orders, wake tokens, turn correlation, queue fairness, human messages, and multiple simultaneous holds. `current` cannot simultaneously be freely released and implicitly used by the next delegation. Define terminal cleanup and generation checks for cancellation, shutdown, replacement, and stale wakeups.
2. Register each child before replaying early events. Deduplicate child final and close by exact parent/child Order and event IDs. Define fast-child completion before parent turn end and `delegate` plus `wait:true`; neither may generate premature final or duplicate wake.
3. `recentEvents()` does not recover events missed offline. Re-subscribe and reconcile every held child using durable journal-backed `resumeOrderResults`; handle concurrent live events, truncation, failed reconciliation, and parent terminal status explicitly. Process restart recovery is not provided by this draft.
4. Parent `order.failed` can refer to one target, not the whole Order; terminal notification cannot be assumed for every delivery. Specify authoritative parent-state verification, cancellation, deadline, override and replacement, including disconnect. Cancellation cascade currently covers children owned by the same Host only; remote children can remain outstanding.
5. The primary continuation source is the exact child Order's visible reply and close; `subthread.closed` is a parent event and is only emitted within the existing same-Host ownership boundary. Preserve `orderReplyView` semantics for legacy replies, accepted finals, operator overrides and hidden audit events. Make truncated or missing results explicit.
6. Interim replies do not update the online idle deadline. Successful heartbeats extend the default unicast idle deadline only; explicit, broadcast and hard deadlines remain absolute, and failover or lost connectivity may terminate earlier.
7. A final reply does not automatically prove projected `done`: strict timestamp ordering, partial child views and cross-Host clocks can yield `awaiting_report` or `unknown`. Specify exact-Order and Thread projections and use explicit authorized reporting or a separately designed causal proof where necessary.
8. Apply the same pending-delegation policy to every final path, including `cafe_reply(finalResult:true)`. Define abort, decline, operator takeover, clarification and cancellation; never silently treat an earlier progress message as final.

Before implementation, revise this design around a bounded continuation state machine, compare it against the existing late `order/report` approach, and independently review the revised spec. Include deterministic tests for each edge above and a real Pi/OMP event-order check. The original request stream closes with its Order, so late reporting alone has a different user-visible contract and must not be represented as equivalent.
