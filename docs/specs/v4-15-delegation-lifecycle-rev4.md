# v4-15 rev.4 — Delegation continuation via the existing late-report path (#120, #197)

Status: **rev.4 PROPOSED — awaiting owner approval; not for implementation yet.** Supersedes rev.1,
rev.2 (rejected) and rev.3 (rejected by independent review; see §2). This rev.4 adopts the review's
recommended minimal design.

## 1. What actually breaks (round-46 trace)

A pi/omp front door that delegates a multi-step job (dev → rev → summary) fails in three stacked
ways (`issue-20261119.md`, #120 round-46 note, Thread `01M8NK14YEV5QV0M8J92NF6F8G`):

```
06:42:21.8  child Thread (dev) created by orch
06:42:25.9  order.replied final=true  "等 dev 回报后派 rev"   ← closing turn text, auto-final
06:42:25.9  order.final-accepted / order.closed   ← parent closes BEFORE dev finishes
06:43:55.2  order.replied final=true  dev finishes (90 s late)
06:43:55.2  subthread.closed  appended to parent; orch never woken to continue
```

1. **Auto-final.** `finish()` (`packages/pi-extension/src/index.ts` ~449/500) submits the turn's last
   text as a *final* reply whenever `current.lastText` is set, so "I delegated X" closes the parent.
2. **No wake of the delegator.** `order.final-accepted` is written (owner-Host only, `acceptAgentFinal`)
   and #250 renders its body — but only for a subscriber, and there is no durable creator→child
   subscription.
3. **No continuation.** Even woken, `cafe_ask({delegate:true})` derives `parentThreadId/`parentOrderId`
   only from `current` (~899), which `finish()` already cleared.

## 2. Why rev.3 was rejected (and what the review got right)

The independent review *verified* the load-bearing fact my rev.3 had buried:

- **The daemon already authorizes a fresh linked child against a parent Order that is closed
  `done`.** With no `threadId`, `prior` is unset, `linkedFollowup` is false, and the registered
  parent recipient passes `parentAgentDelivery` via `wasDelivered(parent, agentId, this.host)`
  (`packages/daemon/src/daemon.ts` ~3160/3218/3267). A cancelled parent is explicitly refused; a
  `done` parent is fine. So **the parent does not need to stay open** for dev→rev.

- rev.3's "keep the parent open" was therefore **harmful**: `finish()` calls `release()` (stopping the
  heartbeat) before replying; an interim reply refreshes the lease once but does not move the idle
  deadline's `lastProgressAt`, so the still-open parent can `deadline_idle`-fail ~90 s later — *exactly*
  at the round-46 dev finish. `thread_busy` would also refuse an ordinary follow-up in the open parent
  (fresh linked children bypass it, but nothing else does). A fast dev close can even empty the set
  before `finish()`, letting the progress text final before rev exists.

- rev.3's wake could not finalize: only draining an incoming `cafe-order` assigns `current`; a
  child-only `cafe-reply` wake leaves `current === undefined`, so `finalResult:true` has nothing to
  close, and `report()` on a still-open parent returns `order_open`.

**rev.4 therefore keeps the normal (one-turn, auto-final) lifecycle and uses the existing explicit
report path for the summary.**

## 3. Design (minimal)

### 3.1 Remember the parent binding across turns (extension)

Add session state `delegation?: { parentThreadId: string; parentOrderId: string; childThreadId: string }`.

- In `cafe_ask` with `delegate: true`, after the child is created, record
  `{ parentThreadId: current.handle.order.threadId, parentOrderId: current.handle.order.orderId, childThreadId: res.threadId }`.
  (The ask tool already computes both parent IDs from `current`.)
- This binding is **only** replaced by a newer successful `delegate:true`, never by an unrelated turn.

### 3.2 Carry the binding only into the matching terminal wake (extension)

- In `onThreadEvent`, when the event belongs to the bound `childThreadId` **and** is the child's
  `order.closed` (the single terminal wake — do NOT also wake on `order.final-accepted`, which can
  precede close and would double-fire), wake the model once with:
  - the child's accepted final body (already rendered by #250), and
  - one explicit line: `Delegated child ${childThreadId} finished. To continue, delegate the next
    step with cafe_ask({ delegate: true, parentThreadId: <p>, parentOrderId: <o>, to, body }) — or,
    when the work is complete, report with cafe_reply({ finalResult: true, text }).`
- Dedupe: the binding remembers the last child that woke; a repeated `order.closed` for the same
  child does not wake again.

### 3.3 `cafe_ask` accepts an explicit parent binding (extension + no daemon change)

- Add optional `parentThreadId`/`parentOrderId` parameters to `cafe_ask`. When present with
  `delegate: true`, they are used **as-is** instead of `current`'s IDs. The daemon authorizes via
  the existing `parentAgentDelivery` branch (§2) — no change to `createOrderInner`.
- When absent, behaviour is today's (derive from `current`).

### 3.4 `cafe_reply({finalResult:true})` falls back to the explicit report when there is no `current`
   but a delegation binding exists (extension)

- If `current` is a live human Order, unchanged (reply final + report).
- If `current` is absent **and** `delegation` is set **and** the parent Order is closed, call
  `client.report({ threadId: parentThreadId, orderId: parentOrderId, text })`. The report path is
  idempotent by exact text (`order/report` dedupes on `(agentId, text)`) and exits
  `awaiting_report` via `taskReported` (round 37).
- **Guard against the wrong Thread:** only use the fallback when the binding's `childThreadId` is the
  most recent child wake this session saw and no unrelated human message has been typed since. If the
  guard fails, require explicit `reportThreadId`/`reportOrderId` (today's contract).

## 4. Scope limits (honest)

- **Requires durable agent identity.** `order/report` checks a *protected* delivery
  (`findDelivery(..., true)`, `packages/daemon/src/daemon.ts` ~1329), which needs `agent-proof` — set
  when an agent registers with a resume proof. Team TUI members (`teamResumeStore`) and managed
  workers have it; a loose non-team pi session may not, so the 3.4 report fallback is scoped to the
  team front-door path. A non-team delegator still gets dev→rev (3.1-3.3) but its summary relies on an
  ordinary final reply in the parent Thread (which projects `done` if it is after the children close).
- **Connected-session only.** 3.2 replays nothing after a process restart. A front door that restarts
  between children resumes work only if the person re-asks; the Thread shows `awaiting_report` and the
  person can ask for a report. Replay of arbitrary closed children is explicitly not promised.
- **Cross-Host.** `subthread.closed` stays a same-Host parent-only system event; a cross-Host child is
  covered by the projector + the explicit report, never by writing to a Thread we do not own.

## 5. §4 invariants kept

- One open Order per Thread — rev.4 never holds anything open; the parent closes normally.
- `awaiting_report` exits on timestamp evidence / an explicit report (`taskReported`).
- A delegated child is a sub-Thread (`parentThreadId`), never a second open Order in the parent.
- Explicit report contract preserved; no guessed `done`; TLS fail-closed unchanged.

## 6. Tests

- `tests/pi-extension.test.ts`: delegating records the binding; a child `order.closed` wakes once with
  the body + binding line; a duplicate close does not re-wake; an unrelated `cafe-order` between them
  does not clobber the binding.
- `tests/pi-extension.test.ts`: `cafe_ask({delegate:true, parentThreadId, parentOrderId})` after the
  parent closed creates the second child and the daemon authorizes it; without the IDs and without
  `current` it still throws.
- `tests/result-closure.test.ts` (extend): `cafe_reply({finalResult:true})` with no `current` and a
  binding reports to the closed parent; a report on a still-open parent returns `order_open`; the
  stale-binding guard requires explicit IDs.
- `tests/delegation-continuation.test.ts` (new, daemon-level): dev→rev→report against one parent,
  parent ends `done` not `awaiting_report`; an interleaved unrelated Order does not misroute the
  report; duplicate terminal delivery wakes once.

## 7. Non-goals

No task DAG, retry policy, held Order, or new durable store. No process-restart replay. No cross-Host
`subthread.closed`. Bridges (codex/claude) keep their turn model.

## 8. Self-review

- **The main residual risk is 3.4's guard.** A binding + an unrelated interleaved turn is the one way
  to misroute a report; the guard (most-recent-child-wake + no intervening human message) is a
  heuristic, not a proof. The explicit `reportThreadId`/`reportOrderId` remains the safe escape hatch,
  and the daemon still enforces that only a real recipient of that exact Order can report.
- **3.2 wakes on `order.closed`, not `order.final-accepted`** — chosen deliberately: an accepted final
  can precede actual close (and `collect:all` complicates it), and waking on both double-fires. The
  trade-off is a child whose final arrives but whose close is delayed; the wake then carries less text.
- **No daemon change** is the biggest strength: the authorization was already there, confirmed by the
  review. If a later test shows `parentAgentDelivery` refuses a closed-parent child, stop and revisit
  (this is the one fact everything rests on).

## 9. Open questions for the owner

1. Ship 3.4's team-scoped report fallback, or also widen `agent-proof`-less sessions? Recommended:
   team-scoped first.
2. Wake on `order.closed` only (recommended) or also on an accepted final for faster dev→rev when a
   runtime closes late? Recommended: close only for v1.