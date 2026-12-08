# Group commit: several recorded events per COMMIT (#319, design only)

Status: draft for independent review; not implemented. Lever (b) of the [write-amplification spec](2026-12-08-write-amplification-design.md).

## 1. Why

- After one commit per event and the batched search index, COMMIT (transaction control) is still the largest SQLite item in the `perf-p99` window, and its cost is the pages it writes.
- Pages are shared across writes in one transaction: five appends to five Threads in one transaction wrote 16.6 WAL pages, against 12.5 for **one** append in its own transaction (3.3 vs 12.5 pages per append). The `events` indexes (13), the totals triggers and `journal_export` pages are touched by every event.
- Under load the daemon is CPU-bound and queueing (p50 ≈ 65–70 ms of a 4.6 ms single round trip), so several events arrive per event-loop turn: the case group commit amortises.

## 2. Contract that must not move

1. An event is durable at the COMMIT that contains it.
2. **Nothing that claims or reveals an event leaves the process before that COMMIT**: RPC responses (`Peer.respond`), notifications (`Peer.notify`: subscribers, UI tabs, children, uplink, direct links), SSE, HTTP responses (`send`), and the JSONL export.
3. In-memory "landed" state (`seen`, witness, tracking inputs, dispatch) never runs ahead of a COMMIT that can still fail.

## 3. Design

1. **The group.** The first durable write of an event-loop turn opens the outermost transaction (`BEGIN IMMEDIATE`) and schedules its COMMIT with `setImmediate` (check phase, after the whole poll phase of I/O callbacks). Every recorded event in between is a nested `Store.transaction` (a savepoint, as today). A transaction never spans an `await`: microtask continuations in the same turn join the group; later turns start a new one.
2. **Post-commit work moves to `afterCommit`.** `consumeRecordedEvent` (publication, tracking input, `acceptAgentFinal`, dependent replay) is queued with `store.afterCommit` instead of running when `writeRecordedEvent` returns; the queue runs in order after the group's COMMIT. The publication guard (`inTransaction` → throw) stays and now proves the ordering.
3. **Outbound gate.** `Peer.respond`/`Peer.notify` and HTTP `send` consult one gate (`store.inTransaction`): while a group is open, frames are queued per connection and flushed after COMMIT, in order. One gate at the transport layer instead of auditing every call site; it also coalesces several frames per socket into one write (the 14 % `writev` self time).
4. **COMMIT failure is fail-stop.** If the group's COMMIT fails, in-memory state for every event in it has moved (tracking, metas, `seen`). Rolling all of that back is not tractable, so the daemon logs the error and exits; the supervisor (launchd/systemd) restarts it and recovery rebuilds from the durable state — the same path as a crash, which is already tested. A savepoint failure (one event) is handled as today: that event's call throws and its savepoint rolls back; the group continues.
5. **Bound.** A group closes early after N events (e.g. 256) or when a write needs a fresh `BEGIN` for a second process (the Connector CLI waits at most one turn under `busy_timeout`).
6. **Opt-out paths.** Order recovery at start-up, journal import, retention and other bulk paths already batch; they keep their own transactions (they run outside a group or close it first).

## 4. Questions for review

- Are there outbound paths that bypass `Peer`/`send` (WebSocket upgrade handlers, `ws` pings, file downloads, supervisor IPC to workers carrying Order ids)?
- Does any code path read its own write through another connection (e.g. a second `DatabaseSync` in the same process) and so need the COMMIT first?
- Is fail-stop on COMMIT failure acceptable for a launchd-supervised daemon and for tests (`runDaemon` in-process)?
- Is `setImmediate` the right boundary, or should the group close at the end of each macrotask (less batching, simpler)?

## 5. Acceptance (when implemented)

- `commits-per-event`: under N concurrent Orders the event commits are < events.
- Ordering tests: no frame, SSE line or HTTP body carrying an event id leaves before its COMMIT (gate assertion); fail-stop on a forced COMMIT failure; savepoint failure isolates one event.
- `perf-p99` interleaved A/B (full and quick).

## 6. Independent review (2026-12-08) — adopted into the design; implement in this revised form

- **C1 adopted (drain re-entrancy).** After the group's COMMIT the after-commit queue drains in a "draining" state; a write issued by a drained action (tracking, `acceptAgentFinal`, `finishTracking`) runs as an ordinary single commit, as today — it does not open a new group. The publication guard becomes "not inside the group being committed". Otherwise the first emitting action would open a group and every later queued `consumeRecordedEvent` would hit the guard, be swallowed by `runAction`, and never publish.
- **C2 adopted (tracking order).** Publication and tracking input are separated: publication (frames, `emit("thread")`) is deferred to the commit; the tracking input stays where it is today relative to `emitEvent` callers. Audit every `emitEvent` caller that sets tracking or dispatches afterwards (`createOrder` sets tracking after `order.created`; `order.routed` is followed by `dispatch`) with a test per caller; `writeRecordedEvent`'s early `tracking` capture must be re-read after commit.
- **C3 adopted (outbound paths).** The gate sits on the two `socket.send` sites in `Peer` (pre-encoded notify and `write`), on the SSE writer, and on JSON `send`. Static files and artifact downloads stay ungated (no event ids). Confirm worker-facing paths (supervisor ↔ worker go through `Peer` on loopback).
- **I1 adopted (fail-stop hook).** `RunOptions.onFatal` (default `process.exit(1)`); never via graceful `stop()` (it would write into the poisoned group); no gate flush, no after-commit actions on failure. Nothing has left the process, so exiting keeps the contract. Cost stated honestly: a COMMIT failure (realistically SQLITE_FULL / IOERR) now drops every in-flight RPC and the uplink instead of failing one call. **User decision required** (handoff).
- **I2/I3 adopted.** `order.replaced` publishes mid-path via `finishTracking`: test that its frames are gated. Test "B in a later callback of the same turn, A's COMMIT fails". Callers of `afterCommit` (export, lag, search schedule) must not assume the file is exported on return.
- **Boundary.** Build the per-macrotask boundary (`queueMicrotask`) first: smaller window and in-memory exposure, still batches multi-event handlers; move to `setImmediate` only if `perf-p99` A/B under load justifies it.

## 7. As built (Round 93, user decision: fail-stop, per-callback groups)

- **More conservative than §3:** publication and tracking still run synchronously (in-memory order unchanged, so review C1/C2 do not arise); only bytes wait. One gate per daemon: `Peer.send` (the single frame exit, set on every daemon-created Peer), and `res.write`/`res.end` wrapped in `handleRequest` (HTTP bodies and SSE). Groups commit in a `queueMicrotask` opened by the first recorded event of a callback. COMMIT failure → `RunOptions.onFatal` (default: log, exit 70). Thread file removal moved to after-commit; export lag is re-derived per Thread (with several appends of one Thread in one group, one export writes them all and delta accounting drifted).
- **Root cause of the load regression found in the first build:** the gate opened only after the group's after-commit drain (JSONL exports), so the first frame of a group waited for every export in it — measured up to 50 ms of drain plus up to 27 ms of COMMIT under 4-way parallel test load, which tripped the tests' 300 ms ack timeout (`replication-cursor` Root→child: the Order failed on pc1 before the ack arrived). The gate now opens right after COMMIT (the export is not the authority). Result: that case 6/6 instead of 1/6; the 6-file multi-Host stress 7/8 clean (the one failure is the known `team-sessions` load flake, which main shows at 1/4).
- **Measured:** sequential round trip 7 events → 4 commits; 12 concurrent Orders 84 events → 4 commits. `perf-p99 --quick`, 6 interleaved pairs under heavy external load (25–44): throughput ≥ main in 6/6 pairs (median 45 → 66 orders/s), round-trip p99 lower in 6/6 (median 247 → 162 ms). Noisy; direction consistent.
- Tests: `tests/group-commit.test.ts` (every gated frame's event ids are readable from a second read-only connection when the frame leaves; a forced group COMMIT failure is fail-stop and leaks no frame) — both fail with the gate disabled. `host-assignment-relay`: file faults are injected after the group commit; the `no-newline` arm folded into `complete`.
