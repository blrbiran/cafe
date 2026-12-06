# Round 85 Implementation Plan — Phase 1: single authority (SQLite events)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement task-by-task. Steps use `- [ ]`.

**Goal:** Make `events` the only read model. Extract named-fact columns on write, answer every read from SQL, delete the four compensating arms (file scan, in-memory journal index, derived projection, byte-offset readers), keep JSONL as a lagging export, and import existing journals on demand. No user-visible behaviour change.

**Architecture:** `Store.appendEvent` commits one transaction into `events` (columns + json) and then appends the same bytes to the Thread's JSONL as an export. Reads resolve `file → threadId` and query `events`. `ensureImported` imports a Thread's file the first time it is touched. `OrderFacts` becomes one SQL implementation. `journal-index`, `order_facts`, `order_deliveries`, `subthread_closed`, `event_offsets` and the scan fallbacks are deleted. `pending_events` and `replayAssignmentEvents` are **kept** (Phase 2 owns their retirement).

**Tech Stack:** TypeScript (Node ≥ 22.19, type stripping), `node:sqlite` `DatabaseSync`, `node:fs`, vitest.

**Spec:** `docs/superpowers/specs/2026-12-07-cafe-architecture-master-plan-v4-design.md`

## Global Constraints

- **No behaviour change.** Every read returns the same answer as today for the same journal bytes. The equivalence table is the control arm; it is rewritten to compare SQL against a frozen fixture, not against a second live arm.
- **JSONL is an export, never a source of truth.** Nothing may read a `.jsonl` to answer a question except `ensureImported`. A test that writes JSONL directly must still pass — `ensureImported` covers it.
- A read never falls back to a file scan. If SQL throws, the error propagates (and is counted) — silence is worse than an error.
- `pending_events`, `stagePendingEvent`, `listPendingEvents`, `removePendingEvent`, `pendingDependentThreads`, `replayAssignmentEvents` are **not deleted** this round.
- Do not touch protocol, TLS, authorization, close-selection semantics, or the user-visible API.
- Every deleted test names its replacement coverage in the commit body.
- Before each commit: `npm test`, `npm run typecheck`. Before the integration step: also `npm run routing:eval`, `npm run build:web`, `node scripts/p2-drill.ts` (rewritten to the new path).
- Do not touch `~/.cafe`. Do not push until the final step, which this round is authorized for.

## Baseline (measured 2026-12-07, this checkout)

- `npm test`: **294 files / 1,857 passed / 2 skipped**.
- Product TS/TSX 43,493; tests 37,059 lines / 294 files.
- `daemon.ts` 8,997 lines / 347 methods; `store.ts` 2,503 lines / 26 tables / 156 `prepare` calls.
- `store.ts` journal engine + projection ≈ 830 lines; `journal-index.ts` 338; tests bound to the old surface: 55 files.
- Live `~/.cafe`: 60 threads, 520 events, `order_facts` 0 rows, authority `jsonl` 60 / `sqlite` 0.

---

## Task 0: Freeze the behaviour table

Before touching product code, capture the answers the current implementation gives, so later tasks can compare against data rather than a live second arm.

**Files:**
- New: `tests/fixtures/journal-answers.json` (generated, committed)
- New: `scripts/capture-journal-answers.ts`
- Modify: `tests/order-facts.test.ts`

**What to capture.** One stream per scenario, each with the full answer of every read method:

1. `plain`: created → assigned → delivered → acked → heartbeat → replied → final reply → reported → closed(done)
2. `replacement`: created(o1) → replied → replaced(o2) → created(o2) → replied(o2) → closed(o2)
3. `at-zero`: a final reply and a close with `at: 0`
4. `heartbeats`: 50 heartbeats between the question and the close
5. `malformed`: a corrupt middle line, a legacy scalar line (`null`, `42`)
6. `torn-tail`: a truncated final line
7. `multi-close`: two `order.closed` for the same Order
8. `ambiguity`: the same assignmentId on two lines with different bodies

For each: `readEvents`, `readOrderEvents(o1)`, `readOrderEvents(o2)`, `readOrderClose(o1)`, `readOrderResultMarkers`, `readEventsPage(3)`, `readEventsPage(3, before=<mid eventId>)`, `readEventsSince(<mid at>)`, `readEventsAfter(<mid eventId>, 2)`, `readEventsAfter(<missing>, 2)`, `readMatchingEvents`, `findEventById` (hit and miss), `getOrderAssignment` (hit, miss, ambiguous), and all twelve `OrderFacts` methods.

- [ ] **Step 1:** Write `scripts/capture-journal-answers.ts`. It builds each scenario's file bytes in a temp home, opens `new Store(home)` on today's code, calls every method, and writes `{scenario: {method: answer}}` as JSON. Answers are the parsed envelopes, so comparison is deep-equal.
- [ ] **Step 2:** Run it; commit the fixture. Read it once by eye against the spec's stated semantics (this is the last chance to notice that the spec mis-describes something).
- [ ] **Step 3:** Add `tests/journal-answers.test.ts` that replays each scenario into a Store and asserts every answer deep-equals the fixture. It passes today by construction.
- [ ] **Step 4:** Commit `test(store): freeze the journal answer table before the single-authority rework`.

**Gate:** the fixture covers every method that Task 3 rewrites. A method with no fixture entry is a missing control arm.

---

## Task 1: `events` columns and the extractor

**Files:**
- Modify: `packages/daemon/src/store.ts` (schema, `eventColumns`, insert statements)
- New: `packages/daemon/src/event-columns.ts`
- Test: `tests/event-columns.test.ts`

**Design.** `eventColumns(env)` is a pure function returning exactly the columns in spec §3.1. It is the **only** place that knows how an event maps to a column. Written once, used by insert, import, and (later) the tests that compare SQL answers against json.

Rules, all from reading `ThreadEvent`:
- `type = env.event.type`
- `agent_id`: `order.delivered|acked|heartbeat|replied|final-accepted|reported|declined|dispatch-failed|failed` → `env.event.agentId`; else NULL
- `assignment_id`: `order.assigned` → `env.event.assignment.assignmentId`; `order.delivered|acked|heartbeat|replied|final-accepted|reported|declined|dispatch-failed|failed` → `env.event.assignmentId ?? NULL`; `order.replaced` → NULL (it carries an array; the array is expanded into `order_assignments`, not a scalar column)
- `previous_order_id`: `order.replaced` → `env.event.previousOrderId`
- `target_agent_id`: `order.overridden` → `env.event.targetAgentId`
- `child_thread_id`: `subthread.closed` → `env.event.childThreadId`
- `from_host`: `order.created` → `env.event.order.from.host`; `order.replaced` → `env.event.order.from.host`; else NULL
- `clarification_recipient`: `order.created` with `clarificationRecipient` → `"1"` (a boolean flag; the value is not needed, only its presence — the predicate is `!!clarificationRecipient`)
- `source`: `order.replied|reported` → `env.event.source ?? NULL`
- `text_hash`: `order.replied|reported|overridden` → `sha256(env.event.text)`; else NULL
- `needs_human`: `order.created` → `event.order.needsHuman ? 1 : NULL`
- `final`: `order.replied` → `event.final ? 1 : 0`; `order.overridden` → `event.final ? 1 : 0`; else NULL
- `audit_only`: `order.replied` → `event.auditOnly ? 1 : NULL`
- `awaiting_owner`: `order.replied` → `event.awaitingOwner ? 1 : NULL`
- `protected`: `order.delivered` → `event.protectedIdentity === true ? 1 : NULL`
- `status`: `order.closed` → `event.status`; `subthread.closed` → `event.status`; else NULL
- `host` is already a column (`env.host`), `event_host_id` already a column.

- [ ] **Step 1: Failing test.** For every variant of `ThreadEvent` (19 shapes including `order.replaced`), assert `eventColumns(env)` returns exactly the expected object, including the NULL cases. Include an envelope with no `eventHostId` and one with `actor`.
- [ ] **Step 2: Implement** `event-columns.ts`. Round-trip check inside the test: for each event, `JSON.parse(JSON.stringify(env))` then `eventColumns` gives the same result (proves nothing depends on a class instance).
- [ ] **Step 3:** Extend the `events` schema with the columns and the seven indexes. Migrate an existing table with `PRAGMA table_info(events)` + `ALTER TABLE ... ADD COLUMN` for each missing column, then `UPDATE` existing rows by re-parsing their `json` once (bounded by row count; a home with 60/520 rows is instant; a large one is a one-time pass and is logged).
- [ ] **Step 4:** Use `eventColumns` in `commitEventToSqlite` and `importThreadEvents`.
- [ ] **Step 5:** Add an assert in the write path (dev/test only, behind `process.env.CAFE_STRICT_COLUMNS`) that the columns match a parse of the json just written. This catches a drift the moment it is introduced.
- [ ] **Step 6:** Run `npm test`, commit `feat(store): extract the named-fact columns into events`.

**Gate:** the extractor test covers every event type; the backfill of existing rows leaves every row's columns equal to `eventColumns(parse(json))`.

---

## Task 2: Commit-then-export write path

**Files:**
- Modify: `packages/daemon/src/store.ts` (`appendEvent`, `commitEventToSqlite`, new `exportEvents`)
- New: `packages/daemon/src/journal-export.ts`
- Modify: `packages/daemon/src/daemon.ts` (`journalSize` consumers → seq; `stats.appendBytes`)
- Modify: `packages/daemon/src/followup-outcome.ts` (offset → seq)
- Test: `tests/journal-export.test.ts`, `tests/store-events-authority.test.ts` (rewrite)

**Design.** Spec §3.2. Key points the implementation must not miss:

1. The transaction is `BEGIN IMMEDIATE`; `seq = lastSeq(threadId) + 1` computed inside it.
2. Conflict check uses `order_assignments` only. With no row, there is no conflict — the old scan fallback existed because the journal could hold pre-projection assignments; after `ensureImported` (Task 6) that is impossible, but in Task 2 order, `ensureImported` does not exist yet. **Therefore Task 2 keeps the old fallback** and Task 6 removes it. Write this down in the commit body.
3. A same-id same-json replay returns 0 and does not re-export.
4. Export appends `json + "\n"` for every row with `seq > export_seq`, in seq order, in one `appendFileSync`; then updates `export_seq`. If the file does not end with `\n` (a torn tail from an older writer), insert one separator first.
5. Export failure is logged and counted (`exportFailures`, `exportLagSeq`) and never rethrown.
6. `appendEvent` returns the bytes written **if the export completed**, else 0. Callers treat the number as a health counter (`stats.appendBytes`), not as a correctness input — verify by grep that nothing branches on it. (Today `daemon.ts:6345` uses `journalSize` before the append and `bytesWritten` only for the follow-up projection; both become seq.)

- [ ] **Step 1: Failing tests.**
  - same id + same json → second append writes nothing, `readEvents` has one row, export_seq unchanged
  - same id + different json → throws
  - two `Store` handles alternating appends → seq 1..n, no gaps, no duplicates
  - kill between file append and commit is **no longer possible**; instead assert: commit happened, export did not (inject an export failure) → `readEvents` has the row, file lacks it, `exportLagSeq === 1`, a second `exportEvents()` call writes it and clears the lag
  - torn tail before the first export → separator inserted, file parses
  - `deleteThreads` removes `events` and `journal_export` rows
- [ ] **Step 2:** Implement the transaction and `exportEvents`.
- [ ] **Step 3:** Switch `daemon.ts` to seq: `replacementAppend` carries `seq`; `projectFollowupEvent` takes `seqBefore/seqAfter`; `followup_projection_progress.offset` is renamed in place (`ALTER TABLE ... RENAME COLUMN offset TO seq` is not available for a reused table cleanly — instead add `seq INTEGER`, migrate old rows to `seq = 0` so they replay once, and drop the old column's use in code).
- [ ] **Step 4:** Rewrite `tests/store-events-authority.test.ts` to the new invariants (the old ones assert the demote-to-jsonl behaviour that no longer exists).
- [ ] **Step 5:** Run `npm test`, commit `feat(store): commit events to SQLite first and export JSONL after`.

**Gate:** no test asserts a `journalSize` value; `grep -r journalSize packages/` is empty except the deletion task.

---

## Task 3: Read everything from SQL

**Files:**
- Modify: `packages/daemon/src/store.ts` (every read method in spec §3.3)
- Modify: `packages/daemon/src/server.ts` (`readEventsAfter` unchanged signature)
- Modify: `packages/daemon/src/daemon.ts` (`readEventsFromOffset` call at 8839 → `readEventsFromSeq`)
- Test: `tests/journal-answers.test.ts` must pass unchanged

**Design.** Spec §3.3 table. The two traps:

- `readEventsSince`: suffix after the **last** event with `at < since`, not `at >= since`.
- `readEventsPage`: `hiddenHeartbeats` counts only rows between the stop point and the tail; the `before` cursor row is neither returned nor counted.

Implement `readEventsPage` as: resolve `before` → `beforeSeq` (or `MAX(seq)+1`); then
```sql
SELECT json, seq FROM events WHERE thread_id=?
  AND seq < ? AND (? OR type <> 'order.heartbeat')
  ORDER BY seq DESC LIMIT ?+1
```
`hasMore` from the `limit+1`th row. `hiddenHeartbeats` from
```sql
SELECT COUNT(*) FROM events WHERE thread_id=? AND type='order.heartbeat'
  AND seq < ? AND seq > COALESCE((SELECT MIN(seq) FROM (SELECT seq FROM events WHERE thread_id=? AND seq<? ... LIMIT ?)), 0)
```
— simpler and equal: count heartbeats in the seq range `[stopSeq, beforeSeq)` where `stopSeq` is the `limit+1`th retained row's seq (or 0). Verify against the fixture rather than reasoning.

`readOrderEvents` window rule stays: take all rows matching `order_id = ? OR previous_order_id = ?`, then slice from the **last** creation.

`getOrderAssignment`: unique-key lookup, then re-read the json and run the existing `findAssignment` rule over **all** rows with that assignmentId (ambiguity is defined over all occurrences, not the key row alone). The key row is `ambiguous=1` → look up all rows and reproduce the throw.

- [ ] **Step 1:** Rewrite each method. Keep signatures. Delete `scanBackward`'s file branch **after** the fixture test passes.
- [ ] **Step 2:** Run `tests/journal-answers.test.ts`. Every diff is a bug in the new implementation; do not edit the fixture.
- [ ] **Step 3:** Delete `JournalIndex` usage from `store.ts`, `journalIndexStats`, and the health field. Delete `journal-index.ts` and `tests/journal-index.test.ts`, `tests/store-journal-index.test.ts` — replacement coverage: `tests/journal-answers.test.ts` (every predicate) plus the new point-lookup timing test in Task 7.
- [ ] **Step 4:** Run `npm test`, commit `refactor(store): answer every journal read from the events table`.

**Gate:** the answer fixture passes; `readBytes` per read is constant with history (asserted in Task 7); no `existsSync(file)` left in a read path except `ensureImported`.

---

## Task 4: One `OrderFacts` implementation

**Files:**
- Modify: `packages/daemon/src/order-facts.ts` (delete `ScanOrderFacts`, `ProjectionOrderFacts`; add `SqlOrderFacts`)
- Modify: `packages/daemon/src/store.ts` (delete projection tables, fold, rebuild, debug hooks)
- Delete: `packages/daemon/src/order-projection.ts`
- Rewrite: `tests/order-facts.test.ts` (one arm), delete `tests/order-projection.test.ts`, `tests/order-projection-crash.test.ts`

**Design.** Each method is one query. `deliveryEvidence` filters on the columns that exist (`order_id`, `thread_id`, `host`, `event_host_id`, `agent_id`, `assignment_id`, `protected`); `requireAssignmentId` becomes `assignment_id IS NOT NULL`. `reportExists` on `(order_id, text_hash)` then re-check `agent_id`/`source` in SQL. `clarificationAnswer` = `type='order.created' AND clarification_recipient='1'` (+ `from_host` when given). `clarificationQuestion` = `type='order.created' AND needs_human=1`. `overridden` = `type='order.overridden' AND final=1 AND target_agent_id=?`. `childClosed` = `type='subthread.closed' AND child_thread_id=?`. `finalReply` = `type IN ('order.replied','order.final-accepted','order.overridden')` ordered by seq desc, then `orderReplyView(...)?.final === true` checked on the parsed row — a single row, not a scan of candidates, because a non-final override cannot hide an earlier final reply only if the predicate is exactly "last final"; **check the fixture**: if the fixture shows the scan skipping a non-final override to find an earlier final reply, the SQL must walk up to N rows (bounded 64) and the test must cover it.

- [ ] **Step 1:** Delete the two old classes; add `SqlOrderFacts`.
- [ ] **Step 2:** Keep `tests/order-facts.test.ts`'s behaviour table, point it at `SqlOrderFacts` over a Store whose journal was imported. Add the adversarial cases from spec §6.3.
- [ ] **Step 3:** Delete the projection schema, `projectEvent`, `rebuildOrderProjection`, `foldOrderFacts` wiring, `event_offsets`, `readAtOffsets`, `eventOffset`, `threadJournalRow`, `projectionCoversFile`, `threadJournalComplete`, and every `debug*Projection*` / `debugOrderFacts*` / `debugThreadJournal` / `debugClearProjection` method. Drop the tables in `initialize` (`DROP TABLE IF EXISTS order_facts, order_deliveries, subthread_closed, event_offsets`) — a **destructive** schema step; the data is derived and importable from JSONL, and the tables are empty in the live home (verified: `order_facts` 0 rows). Record this in the commit body.
- [ ] **Step 4:** Run `npm test`, commit `refactor(store): one SQL implementation for named order facts`.

**Gate:** `order-facts.test.ts` passes on one arm; `grep -r 'ScanOrderFacts\|ProjectionOrderFacts\|order_facts' packages/` is empty.

---

## Task 5: Retire the witnesses and byte-offset helpers

**Files:**
- Delete: `packages/daemon/src/journal-witness.ts`, `tests/k1b-byte-witness.test.ts`, `tests/k1b-witness-proof.test.ts`, `tests/k1b-strict-witness.test.ts`, `tests/k1b-recovery-baseline.test.ts`, `tests/fixtures/k1b-*`
- Modify: `packages/daemon/src/store.ts` (delete `confirmAssignmentAppend`, `journalSize`, `readEventsFromOffset`, `readFileEvents` → move to import module)
- Modify: `packages/daemon/src/daemon.ts` (delete the `AssignmentAppendWitness` plumbing, `writeRecordedEvent`'s `witness` parameter)

- [ ] **Step 1:** `grep -rn 'appendWitnessedFrame\|journal-witness' packages/` → only tests and itself. Delete.
- [ ] **Step 2:** `grep -rn 'confirmAssignmentAppend'` → only the witness path. Delete both ends.
- [ ] **Step 3:** `grep -rn 'journalSize\|readEventsFromOffset'` → must be 0 after Task 2/3. Delete the methods.
- [ ] **Step 4:** Run `npm test`, commit `refactor(store): retire the journal witness and byte-offset reads`.

**Gate:** `npm test` green; the deleted tests' coverage note names (a) `ensureImported` torn-tail handling, (b) `events` primary-key idempotence, (c) the export separator.

---

## Task 6: On-demand import

**Files:**
- Rewrite: `packages/daemon/src/events-migration.ts` → `packages/daemon/src/journal-import.ts`
- Modify: `packages/daemon/src/store.ts` (`ensureImported` on every entry point; `journal_export.imported_signature`)
- Modify: `packages/daemon/src/index.ts` (delete the startup `migrateAllThreads` call)
- Modify: `packages/daemon/src/config.ts` (delete `store.authority`)
- Modify: `scripts/migrate-events.ts` (becomes `--all` warm-up)
- Rewrite: `tests/events-migration.test.ts` → `tests/journal-import.test.ts`
- Delete: `tests/final-reply-backfill.test.ts`, `tests/final-report-backfill.test.ts` **only if** the backfills go (they read journals via `readEvents`, so they keep working; keep them)

**Design.** Spec §3.4. `ensureImported(file)`:
1. in-process `Set<string>` of imported threadIds — zero cost afterwards
2. `SELECT 1 FROM events WHERE thread_id=? LIMIT 1` — if a row exists, mark and return
3. `existsSync(file)` else mark and return
4. `importFile` in one transaction; on success mark; on failure log and **do not** mark (next access retries)

`importFile` stores `imported_signature` (the `dev:ino:size:mtime:ctime` signature at import end). Every `ensureImported` after the first does a `statSync` and compares; a mismatch re-imports only the tail (`event_id` idempotent) and counts `externalAppends`.

- [ ] **Step 1: Failing tests.** fixture-written journal is readable without any append; torn tail gets a separator on first export; malformed middle line is skipped and listed in `importReport.skipped`; duplicate id same json is idempotent; duplicate id different json is listed and skipped; a re-run imports nothing; a file appended after import is re-read on the next access; two `Store` handles over the same home both see the same rows.
- [ ] **Step 2:** Implement. Delete the strict-blocking semantics; the report is `{imported, skipped, conflicts, externalAppends}`.
- [ ] **Step 3:** Delete the `store.authority` config key and its `config-keys` test entry; the startup migration call; keep `scripts/migrate-events.ts` as `--all`.
- [ ] **Step 4:** Run `npm test`, commit `feat(store): import a journal on first touch instead of a startup migration`.

**Gate:** every test that writes a `.jsonl` by hand still passes. `grep -rn 'authority' packages/*/src` is empty except an unrelated "operator authority" phrase.

---

## Task 7: Health, drill, perf, and the deletion ledger

**Files:**
- Modify: `packages/daemon/src/daemon.ts` (`metrics()`), `packages/daemon/src/server.ts` if needed
- Rewrite: `scripts/p2-drill.ts` → `scripts/authority-drill.ts`
- Modify: `scripts/perf-query-recovery.ts` (assert read rows/bytes do not grow with history)
- Modify: `docs/specs/2026-12-04-cafe-architecture-roadmap.md`
- Delete: tests whose only subject was a deleted arm (list in the commit body)

- [ ] **Step 1:** `metrics.events` = `{threads, events, bytes, exportLagSeq, exportLagThreads, exportFailures, imported, skipped, conflicts, externalAppends, readFallbacks}`. Remove `eventsAuthority` and `journalIndex`. Update `tests/metrics.test.ts`.
- [ ] **Step 2:** Rewrite the drill to the new path: fresh home → create/assign/deliver/ack/reply/close → assert `events` rows, exported file, lag 0 → delete the file → read still answers from `events` → re-import from a copy of the file → assert equality. 10 checks.
- [ ] **Step 3:** Deterministic perf assertions (no clocks): with 100 and 100,000 events, `readOrderClose`/`readOrderResultMarkers`/`getOrderAssignment`/`findEventById` each read exactly the same number of rows and bytes. `perf-query-recovery.ts` prints the numbers; the test asserts constancy.
- [ ] **Step 4:** Run the full battery: `npm test`, `npm run typecheck`, `npm run routing:eval`, `npm run build:web`, `node scripts/authority-drill.ts`.
- [ ] **Step 5:** Measure the net line change and write it into the roadmap; commit `docs: record the v4 Phase 1 outcome and the deletion ledger`.

---

## Execution record (2026-12-07)

- Tasks 0–5 delivered; Task 6's on-demand import replaced the planned startup migration (the reviewer
  showed a full-history first touch contradicted the performance table, so the import is paged and
  resumes only behind an unchanged prefix hash).
- Task 7 delivered as `scripts/authority-drill.ts` (11 checks) plus `metrics.eventAuthority`.
- The reviewer's three criticals and five importants are fixed with tests; see the spec's §9.
- Still open, recorded in the handoff: out-of-order relay replay before `pending_events` retires,
  cursor replication (Phase 2), quarantining rather than merely reporting a creation-less Thread,
  concurrent-Store timeout semantics, and remaining `readMatchingEvents` call sites.

## Integration

- [ ] Merge `round-85-single-authority` into `main` with `--no-ff` if the branch approach is used, or commit directly if the session works on `main`. This session was authorized to push once at the end.
- [ ] Re-run the full suite on the merged tree.
- [ ] Restart the local Root (`cafe daemon stop` → `cafe daemon start`) and check `/api/health` shows the new `events` metrics and the local home imported its 60 threads.
- [ ] Push `origin/main`.
- [ ] Update `docs/handoff/handoff.md` (§5 new round entry) and the roadmap.

## Risks this plan carries

| Risk | Where handled |
| --- | --- |
| `readEventsSince` written as `at >= ?` | Task 3, `journal-answers` fixture |
| `readEventsPage`'s `hiddenHeartbeats` off by one | Task 3, fixture's `heartbeats` scenario |
| `finalReply` skipping a non-final override | Task 4, fixture's `replacement`/`multi-close` scenarios |
| Dropping the projection tables on a home that has rows | pre-checked: live `order_facts` is 0 rows; the drop is derived data and re-importable |
| Import of a 100k-event file blocking the loop | bounded per-Thread transaction; measured in Task 7; logged |
| External appends to a JSONL after import | signature re-check in `ensureImported` |