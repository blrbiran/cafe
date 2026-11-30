# v4-16 — Order intake must not lose an Order between ack and injection (#257)

Status: rev.2 implemented in round 42. Rev.1 was reviewed independently; the review's corrections are
folded in below (see "Review corrections"). Applies to `@cafe/protocol` (client), `@cafe/pi-extension`,
and the three `@cafe/cli` Bridges (`serve`, `bridge/barista`, `bridge/session-host`).

## Problem

A TUI team member (`omp·tui`) receives an Order, sends `order.acked`, and then never processes it: the
Order stays `working` forever, no reply, no decline, while `cafe agents` reports the member `idle`.
Headless members behave correctly. Three defects combine into a dead Order nothing in cafe can recover:

1. **`drain()` is gated only by `isIdle()`.** A TUI whose run never settles reports
   `isIdle() === false` indefinitely, so an injected-but-unprocessed Order never even reaches the
   `sendMessage` call (or its `message_end` never arrives).
2. **`queue.claim()` ran on `ack`, before it was known the Order was dispatched.** The wrapper was
   `handle.ack = async () => { queue.claim(assignmentId); await ack(); }`. A claimed row makes
   `acceptQueuedAssignment` skip redelivery, so "acked" became "gone from every recovery path" — even
   when the ack itself failed, and even though the Order was never injected.
3. **The inject watchdog only declined when `isIdle()` turned true.** While the session stayed
   (wrongly) busy, the Order's own heartbeat kept the daemon's lease alive forever, so nothing
   anywhere could time it out.

## Design (as implemented)

The separation is **acked ≠ dispatched**, carried by a single boolean, not a new capability.

- `OrderHandle.markDispatched?()` is added (optional, additive). The consumer calls it at the point
  the Order is really handed to its runtime.
- `CafeClient.acceptQueuedAssignment` no longer wraps `ack` to claim. It attaches
  `handle.markDispatched = () => queue.claim(assignmentId)` when a durable queue is present, and the
  row stays **acked-only** (recoverable) until then. Old `claimed: true` rows keep their meaning
  ("dispatched"), so there is **no upgrade redelivery wave**.
- **pi/omp** mark dispatched in `message_end`, where `isOrderMessage()` already proves the injected
  `cafe-order` landed (exactly once via a `dispatched` guard).
- **Bridges** (`serve`, `barista`, `session-host`) have no `message_end`; they mark at hand-off (the
  moment the prompt is sent to the engine/command/session). Without this a Bridge's durable row would
  stay acked-only and be redelivered on every restart — a real double-answer, since the daemon does
  **not** dedupe replies (only the delivery receipt is idempotent).
- `open()` clears `dispatchedAssignments` and `acceptingAssignments`, so a reconnect re-derives the
  in-process dedupe from the durable queue (a *process restart* is the recovery scenario; an
  in-process reconnect re-runs the same rows, and `queue.isClaimed` prevents a dispatched one from
  being redelivered).
- **Watchdog** (`armWatchdog`): a genuinely busy run is extended while `message_end` activity
  continues; a busy session with **no activity for this Order** since the timeout, or past a 4× hard
  ceiling, is declined as `unavailable`. The decline calls `release()`, which also stops the
  heartbeat, so the daemon is not holding a lease on an abandoned Order.

### Why not the two-state queue (`{acked, dispatched}`) rev.1 proposed

The review showed the two-state file shape adds a format migration and a capability gate
(`AgentIdentity` has no capability field), while a single "claim on dispatch" boolean already
separates the two states: an unclaimed row is acked-only (recoverable), a claimed row is dispatched.
One boolean, no schema/capability plumbing, no upgrade wave. Adopted.

## Review corrections folded in

1. "A reconnect can redeliver an acked-only entry" was overstated — the process-local
   `dispatchedAssignments` map and the extension's `known` set also block redelivery; only a
   **process restart** is the recovery path. `open()` now clears both maps. AC#2 is a restart test.
2. `queue.claim()` ran *before* `ack()` resolved, so a failed ack still claimed. Now there is no
   claim on ack at all.
3. "The daemon dedupes so a redelivery wave is harmless" was false for *work*: a re-injected Order
   is answered twice. Hence Bridges must mark at hand-off, and the pi path marks on injection.
4. `serve`/`session-host` construct `CafeClient` **without** a `resumeStore`, so they never take the
   durable-queue path; only `barista` does. `markDispatched` is additive and does not affect them.
5. A capability-gated rollout needs new schema/register plumbing, contradicting "no daemon change".
   Not done; the single-boolean design needs no daemon change.

## Acceptance criteria

1. A TUI member whose runtime never processes the injected message — `sendMessage` records but never
   delivers a `message_end`, `isIdle()` stuck `false` — produces an `order.declined` (reason names
   the stuck state) within the watchdog ceiling, and the Order closes. Tested in
   `tests/pi-extension.test.ts` with the fake-pi harness.
2. After an ack and a **client restart**, an assignment that was acked but not dispatched is
   redelivered; an assignment that was dispatched is not. (Durable-queue test.)
3. The queue never keeps a `dispatched` row with no injected `cafe-order`, and never an acked-only
   row that is unrecoverable.
4. Headless intake is unchanged (existing "serves an Order" test stays green); the Bridges keep
   working (they mark at hand-off).
5. `tests/pi-extension.test.ts` adds the ack-but-not-injected → decline case; a restart test covers
   redelivery.
6. A regression test asserts `drain()` does not return silently with a non-empty queue while busy —
   it either drains later or reports.