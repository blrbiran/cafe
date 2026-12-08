# Events/journal core: one commit per recorded event (#319, Round 93)

Status: reviewed (independent review: 1 CRITICAL, 6 IMPORTANT, all adopted — §6) and implemented. User decision (after Round 92 batch six): events/journal core is the first priority; define the SQLite/JSONL crash ordering before merging commits; accept with `perf-p99` interleaved A/B at equal load.

## 1. Measured

- `perf-p99` window profile under load: `recordEvent` 55 % of time, `appendEvent`'s transaction 26 %, SQLite `exec` (BEGIN/COMMIT) the largest self-time item. Concurrent p50 ≈ 65 ms is queueing in one saturated event loop, so CPU per event is the lever.
- `tests/commits-per-event.test.ts` (new, counting, never timing) on one warm local Order round trip: **7 recorded events, 27 commits = 3.86 commits per event**:
  - 7 append transactions (`Store.appendEvent`'s `BEGIN IMMEDIATE … COMMIT`);
  - 7 autocommit `UPDATE journal_export SET export_seq …` (the export watermark, written after the file append);
  - 7 autocommit `INSERT INTO followup_projection_progress …` (`projectFollowupEvent`, outside any transaction);
  - 4 further explicit transactions (`putThread` for `order.created`/`order.closed`, search/backfill bookkeeping) and 2 autocommits from the publish phase (`agent_events` outcome, owner delivery data).
- WAL with `synchronous = NORMAL`: a commit does not fsync, but each commit takes the write lock, appends every dirty page to the WAL again (the same `events`/index pages are rewritten by consecutive commits), and pays two `exec` round trips.

## 2. Today's ordering contract (Round 85/86, unchanged by this spec)

1. **SQLite is the commit point.** An event exists once its `events` row commits.
2. **The JSONL line is an export written after the commit**, from `events` rows with `seq > export_seq`; an export failure never fails the append and never loses the event (the next export resumes).
3. **`export_seq` never claims more than the file holds.** It is written after the file write, and import never advances it past the last seq it actually read from the file.
4. **Publication follows the commit.** Subscribers, children, uplink, direct links and SSE see an event only after its row committed (`consumeRecordedEvent` runs after `writeRecordedEvent`).
5. **Crash windows today and why they are safe:**
   - after COMMIT, before the file write: `export_seq < MAX(seq)`; the next export of that Thread (or the start-up backlog) writes the missing lines.
   - after the file write, before the watermark UPDATE: the file is ahead of `export_seq` and its signature differs from `imported_signature`; the next access re-imports the file (idempotent by `event_id`, keeps known seqs) and import raises `export_seq` to the last seq present in the file — no duplicate line is written.

## 3. Design

### 3.1 Nested transactions become savepoints (`Store.tx`)

`Store.tx` is re-entrant today with **no** savepoint, and its comment carries a hazard: a body that catches and swallows a nested write's exception commits that write's partial statements. `writeRecordedEvent` does exactly that for the search index and the follow-up projection. The outermost call keeps `BEGIN IMMEDIATE … COMMIT`; a nested call becomes `SAVEPOINT sN … RELEASE sN`, with `ROLLBACK TO sN; RELEASE sN` on throw. The hazard and its comment go away. Cost: a savepoint is a few VM instructions, not a commit.

### 3.2 After-commit actions

`Store.afterCommit(fn)`: inside a transaction, `fn` is queued and runs after the **outermost** COMMIT (in order); discarded on ROLLBACK; outside a transaction it runs at once. A queued action that throws is logged and counted, never re-thrown into a caller whose data already committed. `appendEvent` registers its export (`exportEvents(threadId, file)`) this way, so an append inside an outer transaction exports only after that transaction commits — contract 2 holds whatever the nesting.

`appendEvent` currently returns the exported byte count (a health counter, "nothing may branch on it"). It becomes `void`; the bytes counter moves into the Store's own export statistics (`/api/health` keeps its field).

### 3.3 The export watermark rides the next transaction

After a successful file write, `exportEvents` no longer runs its own `UPDATE journal_export …`. It records the new watermark in memory — `pendingWatermarks: Map<threadId, {exportSeq, signature, size}>` — and the watermark is written:

- at the start of the next outermost transaction (`Store.tx` writes all pending watermarks first, inside the transaction), so a burst of events pays no extra commits;
- in `Store.close()` before the handles and the database close;
- before any reader that needs the persisted row's other columns (`importFile`/`importOffsetOf`, `exportLagForThread`, `seedExportLag`, `deleteThreads`/`removeThreads`).

Readers on the hot path read **through** the overlay instead of flushing: `exportEvents` takes `pending.exportSeq ?? row.export_seq`; `ensureImported` compares the file signature against `pending.signature ?? row.imported_signature`. The overlay always describes bytes this process wrote itself, so it can only be fresher than the row.

The flush is `UPDATE journal_export SET export_seq = ?, exported_signature = ?, imported_signature = ?, imported_prefix_hash = '', import_offset = ?, imported_size = ?, updated_at = ? WHERE thread_id = ? AND export_seq <= ?` — a row another writer (the Connector CLI's own Store) has already imported past is left alone, cursor and all (review I4). Entries leave the map only after the flushing transaction commits, and only if no newer export replaced them (review I3). A stale signature can only cause one extra idempotent import, never a skipped one: it matches the file only if the file is unchanged since we wrote it. There is no idle timer (review: it was the main source of extra commits, and every reader either reads through the overlay or flushes first).

**Crash ordering:** losing the pending map in a crash leaves exactly today's second window (§2.5): file ahead of the row, signature mismatch, re-import on next access, `export_seq` raised to the file's last seq. No new state, no new recovery path; the existing one is exercised more often and is already covered (`tests/journal-*`, `replication-cursor`).

The export-lag counter (`adjustExportLag`) moves with the in-memory watermark, as now.

### 3.4 One transaction per recorded event

`writeRecordedEvent` runs its durable part inside one `store.transaction(fn)` (the public name of `tx`; domain modules still never BEGIN — this is the composition root's unit of work, as v8 C intends):

- the append (event row, assignment rows, `journal_export` row), the follow-up projection and its progress row, the search index (savepoint, best effort as now), carried attachment rows, and the immediate `putThread` for `order.created`/`order.closed`;
- the export runs after COMMIT (§3.2), then `writeRecordedEvent` returns and `consumeRecordedEvent` publishes — contract 4 holds.

**Excluded, unchanged:** `order.replaced`. Its path calls `finishTracking(previous)`, which can emit events (nested `recordEvent` → publish) between the append and the meta write; publishing inside an open transaction would break contract 4. Replacement is rare; it keeps today's per-step commits. Also excluded: staging (`stagePendingEvent`, already one transaction) and skipped/live-only events (no durable write).

**Failure semantics change (stricter, intended):** today a throw after the append (an exception from `putThread`, say) leaves the event committed and the call failing; the witness code then asks the authority whether the event landed. With one transaction the event and its projection commit or roll back together, so "committed but the call threw" can no longer happen for this path. The witness check stays (it still covers `order.replaced` and is cheap); its comment is updated.

**In-memory "landed" state follows the commit (review C1).** `witness.state = "appended"` and `rememberEvent` for creation/assignment/replacement are set only after the transaction returns. The id remembered before the transaction for other events is forgotten again when it rolls back, so a retry is not dropped as a duplicate. The search index and the follow-up projection each run in their own savepoint inside the event's transaction (review I5), so their best-effort failures never commit half of themselves. The export-lag increment is an after-commit action (review I2). `updateMeta`'s in-place mutation of the cached meta before the append is unchanged from today's append-failure behaviour. `consumeRecordedEvent` throws if it is ever reached inside an open transaction (publication guard).

### 3.5 What stays a separate commit

- Activity meta writes (`scheduleMeta`): already batched per Thread by a timer.
- Publish-phase writes (`recordOutcome` → `agent_events`, owner delivery records): after the commit by contract 4; one per final reply/decline, not per event.

## 4. Expected result and acceptance

- **Counting gate** (`tests/commits-per-event.test.ts`, review I6): event-path commits equal recorded events; no standalone `journal_export`, `followup_projection_progress`, search or `events` write commits; total ≤ events + 4. **Measured: 7 events → 7 event commits + 2 registry saves + 2 publish-phase outcome rows = 11 commits (27 before; 3.86 → 1.57 per event, 1.0 on the event path).** The gate counts; it never times.
- **Crash-ordering tests:** (a) kill between COMMIT and export (export throws once): the next append exports both lines in order, no duplicate; (b) a pending watermark lost (Store reopened without `close()`): the file is re-imported once, `export_seq` equals the file's last seq, no duplicate line, `externalAppends` counts it; (c) an after-commit action never runs after a ROLLBACK; (d) a savepoint rollback of the search index leaves the event committed and the index row absent.
- **Equivalence:** the full suite, `causal-reorder`, `team-join-equivalence`, `replication-cursor`, `authority-drill` and `test:release` stay green.
- **Performance:** `perf-p99 --quick` interleaved A/B (baseline main vs branch, alternating, ≥ 3 pairs each, same machine load recorded); accept if throughput does not regress and the measured-window share of `exec` drops. Report whatever the numbers are.

Implemented as `tests/journal-core.test.ts` (export only after the outermost COMMIT and never after ROLLBACK; savepoint rollback keeps the outer writes and drops its after-commit actions; watermark folded into the next transaction and flushed on close; a watermark lost in a crash healed by one re-import with no duplicate line; a second Store appending while a watermark is pending; delete then recreate). Tests that modelled a crash by throwing after the append now model it after the commit (`consumeRecordedEvent`), because a throw inside the event's transaction rolls the event back.

## 5. Out of scope

`pending_events` retirement (cursor replication, next), the JSONL format, fsync policy (`synchronous = NORMAL` stays), and the meta activity timer.

## 6. Review adoption (independent review, 2026-12-08)

- C1 adopted: witness and post-append `rememberEvent` move after the commit; the pre-transaction `rememberEvent` is undone on rollback (§3.4).
- I2 adopted: the export-lag increment is an after-commit action.
- I3 adopted: `exportEvents` reads the overlay for `before`; import flushes first; `deleteThreads` drops the pending entry; entries are removed only after the flushing commit.
- I4 adopted: the flush skips rows another writer has imported past (`WHERE export_seq <= ?`).
- I5 adopted: explicit savepoints around the search index and the follow-up projection.
- I6 adopted: the gate asserts the shape (per-statement), not only a ratio; numbers stated as measured.
- I7 adopted: tests listed in §4; publication guard in `consumeRecordedEvent`.
- MINOR adopted: `ROLLBACK`/`ROLLBACK TO` only when SQLite still has the transaction open, so the original error survives. Idle timer dropped (simpler alternative).
