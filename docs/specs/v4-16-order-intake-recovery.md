# v4-16 — Order intake must not lose an Order between ack and injection (#257)

Status: draft for independent review (round 42). Owner: cafe. Applies to `@cafe/protocol` (client),
`@cafe/pi-extension` (TUI/headless), and the two Bridges that use the same client queue.

## Problem

A TUI team member (`omp·tui`) receives an Order, sends `order.acked`, and then never processes it:
the Order stays `working` forever, with no reply and no decline, while `cafe agents` reports the
member `idle`. Headless members behave correctly. Three independent defects combine into a dead
Order that no part of cafe can recover (ledger #257):

1. **`drain()` is gated only by `isIdle()`.** On a TUI the runtime can report `isIdle() === false`
   for a long stretch (e.g. a session whose run never settles). An Order is acked and queued but the
   inject step never runs, and nothing records *why*.
2. **`queue.claim()` is called on `ack`, not on injection.** `CafeClient.acceptQueuedAssignment`
   wraps `handle.ack` to `queue.claim(assignmentId); await ack()`. After that, a reconnect's
   `acceptQueuedAssignment` sees `queue.isClaimed()` and returns without redelivering — so "ack
   succeeded" == "the Order is gone from every recovery path". The queue file shows `CLAIMED` rows
   with no corresponding injected `cafe-order`.
3. **The inject watchdog cannot fire while `isIdle()` is false.** `armWatchdog` declines only when
   `waited >= ms && isIdle()`, so the dead Order is kept alive forever by its own heartbeat.

## Invariants this design keeps

- **Ack is a delivery receipt, not a claim.** `order.acked` still goes out on arrival (the daemon's
  ack timer must not fire while an Order waits behind another). But "acked" must never mean "we
  will not try again".
- **Exactly once.** An Order is injected at most once per process, and a redelivery of an
  already-injected assignment is not injected again.
- **No new daemon state.** The daemon already knows how to redeliver an unacked assignment
  (`orderReceive`/`assignment_pending`). The client is what hides the Order; the fix is client-side.
- **The daemon's lease still rules.** We do not bypass the daemon's deadline/heartbeat; the client
  must stop heartbeating an Order it is not actually working on (see below), so the daemon can take
  it back.

## Design

### 1. Split "claimed" from "dispatched" in the resume queue

`AgentResumeStore.queue` gains an explicit two-state entry instead of one `claimed` boolean:

- `acked: boolean` — the delivery receipt was sent (set on `ack`).
- `dispatched: boolean` — the Order was actually injected into the runtime (set by the extension on
  `message_end` seeing the `cafe-order` message).

`isClaimed()` is replaced by `isDispatched(assignmentId)`. `acceptQueuedAssignment` redelivers when
the entry is `acked` but not `dispatched`, and skips when it is `dispatched` (exactly once). A
`ack`-only entry is therefore recoverable: a reconnect (or an explicit retry) can redeliver it. The
old on-disk shape (a `claimed: true` row from an older build) is read as `acked: true,
dispatched: false` — the honest meaning, and it becomes recoverable after the upgrade rather than
stranding the rest of that queue.

`CafeClient.handle()` no longer wraps `ack` to claim. Instead it exposes `markDispatched()` on the
`OrderHandle`, and the wrapper exists only if the store has a queue.

### 2. The extension marks dispatch, the runtime is what proves it

`packages/pi-extension/src/index.ts`:

- In `drain()`, after `pi.sendMessage({customType:"cafe-order"}, {triggerTurn:true})`, **do not**
  assume the send landed. The runtime proves it in `message_end`: the existing `message_end` handler
  that matches `isOrderMessage(...)` currently sets `w.seen = true`. Add
  `w.handle.markDispatched?.()` there, exactly once.
- If `sendMessage` throws (a stale `terminal-sessions` pointer is one cause), `drain()` must not
  leave the Order claimed: rethrow into a visible path (decline with the error, or leave the queue
  entry `acked` so a retry can redeliver) and log the reason. Silent return is forbidden.

### 3. The watchdog escalates instead of stalling

`armWatchdog` today only fires when `isIdle()` becomes true. That is wrong for a permanently busy
runtime. New behaviour:

- Keep the existing "busy" grace — a message legitimately queued behind real work should not be
  declined at 120 s while the runtime is making progress. Detect progress from `current` activity
  (any `message_end` for this run, or an interim reply) — not from `isIdle()` alone.
- If `waited >= ms` **and there has been no run activity attributable to this Order** (no
  `message_end` for the injected message, no interim), the Order is stuck regardless of `isIdle()`:
  decline as `unavailable` with a reason that names the state ("injected Order was not processed
  within Ns; the session reported busy but produced no activity"). The decline closes the Order on
  the daemon, which is the visible, recoverable outcome.
- If the runtime reports *specific* busy evidence (an active run that keeps producing
  `message_end`s that are not ours — e.g. a long human-driven run), the watchdog extends but keeps
  re-checking, and after a hard ceiling (e.g. 4× the timeout) declines as busy so the Order does not
  die silently.
- The watchdog must also stop the heartbeat once it declares the Order stuck, so the daemon is not
  holding a lease on an Order the client has abandoned.

### 4. `drain()` reports why it is not draining

`drain()` returning because `!isIdle()` while the queue is non-empty is the silent failure. Add a
low-frequency, de-duplicated UI status line (via `setUiStatus`) such as
`☕ cafe: 1 Order waiting (agent busy)` and a `console.warn` once per Order when the watchdog
escalates. Headless has no UI; the daemon log line from the decline is the record.

## Rollout / compatibility

- The queue file format change is backward compatible: unknown/old `claimed` rows are read as
  `acked && !dispatched`.
- A client that never wires `markDispatched` (an old extension against a new client) would leave
  entries permanently `!dispatched` and be redelivered on reconnect. That is safe (the daemon
  dedupes on `orderReceive`), but to avoid churn the client only enables the two-state queue when
  the extension declares capability `order-intake-v2` at registration. Without it, the client keeps
  the old claim-on-ack behaviour (current behaviour), and the watchdog fix in the extension still
  applies (it is pure client-side).
- **No daemon change is required.**

## Acceptance criteria (mirror ledger #257 but tightened)

1. A TUI member that acks but whose runtime never processes the injected message produces, within
   the watchdog ceiling, an `order.declined` (reason names the stuck state) and the Order closes —
   never a permanent `working`. This is provable with the fake pi harness: a `sendMessage` that
   records but never delivers a `message_end`, with `isIdle()` stuck `false`.
2. After an ack and a client restart, an assignment that was acked but not dispatched is
   redelivered (a new client on the same queue file receives the Order again); an assignment that
   was dispatched is not redelivered.
3. The queue file never contains an entry that is `dispatched` with no injected `cafe-order` in the
   session, and never an `acked`-only entry that is unrecoverable (it must be redeliverable).
4. Headless intake is unchanged (existing `tests/pi-extension.test.ts` "serves an Order" stays
   green); the Bridges (`serve`, `bridge/barista`, `bridge/session-host`) keep working because the
   queue semantics only change for clients that opt into `order-intake-v2`.
5. `tests/pi-extension.test.ts` adds: (a) ack-but-not-injected → decline, no `dispatched` entry;
   (b) restarted client redelivers an acked-only assignment.
6. A regression test asserts `drain()` does not return silently when the queue is non-empty and the
   runtime is busy — it either drains later or reports.

## Open questions for the reviewer

- Is capability-gated rolling (`order-intake-v2`) worth the complexity, or should the two-state queue
  ship unconditionally with "old rows read as acked-only"? The risk of unconditional is a one-time
  redelivery wave after upgrade — but the daemon dedupes on `orderReceive`, so the wave is bounded
  and harmless. My lean: ship unconditionally, simpler; keep the capability only if the reviewer
  finds a concrete harm.
- Should the extension decline at the *hard* ceiling, or leave the Order `acked` and let the daemon's
  own idle-deadline reclaim it? Declining is more visible; leaving it lets the daemon decide. My
  lean: decline, because the whole complaint is that silence is unrecoverable.