# Write amplification: search index as a catch-up projection (#319, Round 93 second batch)

Status: reviewed (independent review: 2 CRITICAL, 4 IMPORTANT, adopted — §5) and implemented. User decision (Round 93): re-profile before choosing the next performance lever.

## 1. Measured (after one commit per event)

- `perf-p99` (full: 10,000-event history, 50 tabs, measured window): transaction control (`Store.control`, mostly COMMIT) **20 %** inclusive; socket `writev` 14 % self (+3.5 % `writevGeneric`); `recordEvent` 60 % inclusive.
- WAL pages per recorded event on a real daemon (warm local Order round trips, autocheckpoint off): **22.3 pages ≈ 90 KB per event**. `events` has 13 indexes and 3 total-maintaining triggers; `threads` has 13 indexes.
- Per operation on a Store with 200 Threads (`tests/zz-wal-probe2`, scratch): one `appendEvent` in its own transaction 12.5 pages; **five appends in one transaction 16.6 pages (3.3 per append)**; one `search.indexEvent` (FTS5 trigram + `search_indexed`) **7.9 pages**; one `putThread` status change 8.1 pages.
- So the cost of a COMMIT is the pages it writes, and pages are shared when several writes share a transaction. Two levers follow: (a) batch the best-effort search index; (b) group commit for events (several events per COMMIT). (b) moves acknowledgements relative to the commit and needs its own spec; this spec is (a).

## 2. Design

1. **The search index is a projection of `events`, caught up by rowid.** A `kv` watermark `searchRowid` records the last `events.rowid` whose searchable text is indexed. `Store.indexSearch()` reads `SELECT rowid, json FROM events WHERE rowid > ? ORDER BY rowid LIMIT 500`, indexes each envelope through the existing `SearchIndex.indexEvent` (dedup by `search_indexed`, unchanged), and moves the watermark, **in one transaction**. It loops pages until caught up. Crash-safe by construction: index rows and watermark commit together; events committed but not yet indexed are indexed by the next catch-up (on open and on the first read).
2. **No index write on the event path.** `writeRecordedEvent` stops calling `search.indexEvent`. After each commit that appended events, the Store schedules one catch-up (`setTimeout`, 100 ms, unref'd; one pending timer at most), so a burst shares one FTS transaction.
3. **Reads catch up first.** `searchIndex`, `countIndexed` and `isIndexed` run `indexSearch()` before reading, so a search never misses an event that committed before it was issued (no visible staleness).
4. **Display address.** `who` for an agent is resolved at index time through `Store.searchAddressOf` (set by the daemon to the registry lookup, as the inline call did); the gap is at most the timer delay.
5. **First open of an existing home.** If `searchRowid` is absent it is set to `MAX(events.rowid)`: those events were indexed inline by earlier versions (or are covered by the existing legacy backfill), so nothing is re-read.
6. **Deletion.** `deleteThreads` does not catch up first (deleting unindexed rows is already correct); inside its transaction the watermark is clamped to `MAX(events.rowid)` so a reused rowid (SQLite reuses `max+1` after deleting the newest rows) can never sit at or below the watermark unindexed.
7. **Imports.** Journal import (`importPage`) inserts rows with new rowids; they are indexed by the catch-up like any other event (previously only the legacy backfill indexed imported history). An import that updates a row in place keeps its rowid and, as before, is not re-indexed.

## 3. Acceptance

- `commits-per-event` gate unchanged or better; the event transaction writes no `search_*` rows.
- Tests: search finds an event immediately after it was recorded (read catches up); catch-up after a simulated crash (watermark behind, reopen) indexes exactly the missing events once; delete-newest-then-insert (rowid reuse) is indexed; a first open of a pre-existing home does not re-index; `cafe search` suites unchanged.
- WAL pages per event (probe) and `perf-p99` interleaved A/B reported as measured.

## 4. Out of scope

Group commit (lever b) — next spec, because acknowledgements and publication must stay after the commit. Index pruning (`events`/`threads` index count) — needs a query-plan audit per index.

## 5. Review adoption and result

- C1: only a Store with `searchAddressOf` (the daemon's) indexes; a Connector CLI Store never does, so `search_indexed` cannot freeze raw agent ids. The daemon starts catch-up after recovery (`startSearchCatchUp`, which also clamps a watermark a crash left above the newest row).
- C2: watermark read, page read, index writes and watermark write run in one `BEGIN IMMEDIATE` transaction.
- I1: no catch-up before delete; clamp inside the delete transaction and on start.
- I2: a read with nothing pending (`MAX(rowid) <= watermark`) takes no write lock.
- I3: the timer catches up at most two pages (1,000 rows) per tick and reschedules; a read catches up fully.
- I4: `close()` clears the timer and marks the Store closed; no final catch-up. The watermark is initialised at open (a lazy first read would have skipped the events appended before it).
- MINOR: a manual `VACUUM`/`.recover`/restore can renumber `events` rowids (no INTEGER PRIMARY KEY); the code never vacuums. After such an operation, delete the `searchRowid` kv key to re-scan from the current end, or set it to 0 for a full idempotent re-index. Events whose old inline index failed stay unindexed, as before.
- **Measured:** WAL pages per event on sequential round trips 22.3 → 20.3; `perf-p99 --quick` interleaved, 3 pairs at equal load (≈9.3), all three in the same direction: 77.8 → 83.7 orders/s (+7.6 %), round-trip p50 70.6 → 67.1 ms. Baseline is the merged one-commit-per-event main, so this gain is the catch-up alone.
- Tests: `tests/search-catchup.test.ts` (no index row on the append, found on the next search; crash catch-up indexes exactly the missing events; rowid reuse after deleting the newest row; first open does not re-index; a Store without a resolver never indexes). Full suite 325 / 1,938.
