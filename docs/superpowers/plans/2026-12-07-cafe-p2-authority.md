# Round 84 Implementation Plan — P2 Authority (SQLite events, bounded startup)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Make SQLite the event authority (P2) behind a per-thread `authority` switch that defaults to today's JSONL behavior, make startup cost proportional only to new work, and retire the test-only and full-scan helpers this replaces. No protocol, TLS, authorization, close-selection, or default-behavior change.

**Architecture:** `Store` gains an `events` table and an `authority` column on `thread_journal`. A thread is answered from `events` only when `authority='sqlite'`; otherwise every existing scan/index path runs unchanged, so the 290-file test suite and both in-process and process projects see today's behavior by default. The projection (`order_facts` etc.) keeps being folded in the same transaction. JSONL becomes an append-only audit export that may lag but must converge.

**Tech Stack:** TypeScript (Node ≥ 22.19, type stripping), `node:sqlite` (DatabaseSync, WAL), `node:fs`, vitest.

**Spec:** `docs/superpowers/specs/2026-12-07-cafe-p2-authority-design.md`

## Global Constraints

- **Default authority is `jsonl`.** `Store` constructed without `authority: "sqlite"` behaves exactly as today. This is the control arm for every test.
- A thread with `authority='sqlite'` answers "no such event" authoritatively from `events`; it never falls back to a file scan. A scan fallback is recorded in a counter and is a bug signal, not a strategy.
- Authorization never reads the projection. `OrderFacts`/`events` locate; the journal row (or its byte-exact `json` copy in `events`) is the evidence.
- JSONL export failure must never fail a commit. The exporter is idempotent and resumes by `(thread_id, seq)`.
- Do not delete `journal-witness.ts`, `pending_events`, or `confirmAssignmentAppend`. Do not touch the protocol, TLS, or authorization rules.
- Every deleted test names its replacement coverage in the commit body.
- Run the full suite (`npm test`), `npm run typecheck`, `npm run routing:eval`, `npm run build:web` before the integration step.
- Do not push until the end-of-round step; this round has one authorized push.

## Baseline (measured 2026-12-07)

- `npm test`: **290 files / 1,827 passed / 2 skipped**.
- `daemon.ts`: 8,993 lines / 368 methods; 31 direct journal reads.
- `store.ts` journal-read method bodies ≈ 257 lines; `journal-index.ts` 338 lines.
- Startup today reads every Thread's every event: 500×50 and 2,000×50 both ≈ 400 ms in a scratch home (the cost is the two full backfills, not the open-order count).
- Live `~/.cafe/cafe.db`: 60 threads, 520 events, `order_facts` 0 rows (projection only starts once this code runs).

---

### Task 1: The `events` table, the `authority` switch, and seq cursors

> Order changed after the independent review: the events table must exist before startup can depend on it, and `journalSize`'s two byte-offset consumers must move to `seq` in the same slice, or export lag silently corrupts replacement append and follow-up projection.

**Files:**
- Modify: `packages/daemon/src/store.ts` (schema; `appendEvent`; add `lastSeq`, `readEventsFromSeq`, `deleteThreads`)
- Modify: `packages/daemon/src/daemon.ts` (`journalSize` consumers at ~6342/6370 → seq; follow-up progress)
- Modify: `packages/daemon/src/followup-outcome.ts` (`projectFollowupEvent`/`recoverFollowupBatch` on seq)
- Modify: `packages/daemon/src/index.ts` (thread `config.store.authority`)
- Modify: `packages/daemon/src/config.ts` (`store: { authority: "jsonl" | "sqlite" }, default jsonl`)
- Test: `tests/store-events-authority.test.ts` (new)

**Schema:** see spec §3.1. `events` table; `thread_journal.authority` (default `'jsonl'`). **No** export-watermark column: JSONL stays synchronously double-written (spec §3.2), so there is nothing to lag and `journalSize` keeps its byte semantics. `DELETE FROM events` added to `deleteThreads`.

**Write path:** when `new Store(home, { authority: "sqlite" })`, `appendEvent` runs today's file append first (unchanged; a failure still throws), then one `BEGIN IMMEDIATE`: conflict check (existing `order_assignments`), `INSERT events` (same event_id + same json → no-op; different json → mark conflict and throw), `foldOrderFacts`, `recordAssignment`, upsert `thread_journal` with `authority='sqlite'`. If the SQL transaction fails, log it and demote the thread to `jsonl` (reads fall back to the file) — do **not** throw, preserving "journal is the authority". Default `authority: "jsonl"` keeps the current code path untouched.

- [ ] **Step 1: Failing tests.** idempotent same-json; conflicting different-json throws; SIGKILL between file write and commit leaves the file line and no/partial `events` row, and `reconcileEventsTail` backfills it on reopen; `deleteThreads` removes `events`; two Store handles alternate appends get monotonic `seq`; `lastSeq`/`readEventsFromSeq` round-trip.
- [ ] **Step 2: Implement** behind the option; keep the jsonl branch byte-identical.
- [ ] **Step 3: Run** the new test + `store.test.ts` + `order-projection*.test.ts` + `followup-outcome-recovery.test.ts`.
- [ ] **Step 4: Commit** `feat(store): commit events to SQLite behind a per-thread authority`.

---

### Task 2: Read the SQLite authority (all Store methods + OrderFacts)

**Files:**
- Modify: `packages/daemon/src/store.ts` (spec §3.3 table)
- Modify: `packages/daemon/src/order-facts.ts` (spec §3.5: sqlite threads never stat the file; the five always-scan methods read `events`)
- Test: `tests/store-events-read.test.ts` (new)

Each method keeps its exact current semantics (spec §3.3 lists them: heartbeat hiding + `hasMore`, `found:false` on over-limit, both result markers, replaced→cancelled close synthesis, assignment ambiguity across all occurrences, byte→seq for follow-up). Equivalence runs one fixture set through both arms (`authority:"jsonl"` vs `"sqlite"`).

- [ ] **Step 1: equivalence table** (`describe.each`), including `at:0`, malformed middle line, torn tail, replacement chain, same-size replacement, SSE over-limit.
- [ ] **Step 2: run, sqlite arm fails.**
- [ ] **Step 3: implement.**
- [ ] **Step 4: run the whole suite; jsonl arm unchanged.**
- [ ] **Step 5: Commit** `feat(store): answer journal reads from the SQLite authority when a thread is switched`.

---

### Task 3: Bounded startup (S6)

**Files:**
- Modify: `packages/daemon/src/store.ts` (`search_backfilled_threads.indexed_seq`, `threadsNeedingIndex`)
- Modify: `packages/daemon/src/daemon.ts` (`backfillSearchIndex` seeks by seq; `recover()` unchanged)
- Test: `tests/startup-bounded.test.ts` (new)

`recover()` keeps deriving every fact (routed/targets/lastProgressAt/final-accepted); its only change is that `readOrderEvents` reads `events` for sqlite threads, so cost tracks the open Order's own events, not the Thread history. Search backfill records `indexed_seq` so an interrupted migration resumes instead of rescanning.

- [ ] **Step 1: failing test** — N threads × M events with a long closed history plus one open Order; second start reads only the open Order's events (counter, not clock); interrupted search migration resumes from `indexed_seq`.
- [ ] **Step 2: implement.**
- [ ] **Step 3: run** `startup-bounded` + `search-index` + `participant-index` + `metrics`.
- [ ] **Step 4: Commit** `perf(store): bound startup to open work and migration cursors`.

---

### Task 4: Retire `commitPendingEvents` and `noLock` (S7)

**Files:**
- Modify: `packages/daemon/src/store.ts` (delete `commitPendingEvents`)
- Modify: `tests/store-event-auth.test.ts` (repoint to `stagePendingEvent` + `replayAssignmentEvents`)

- [ ] **Step 1:** `grep -rn "commitPendingEvents\|noLock" packages/` — record in the commit body.
- [ ] **Step 2:** delete + repoint.
- [ ] **Step 3:** `npx vitest run tests/store-event-auth.test.ts tests/k1b-*` → PASS.
- [ ] **Step 4: Commit** `refactor(store): drop the test-only pending-event writer`.

---

### Task 5: Strict, resumable migration

**Files:**
- Create: `packages/daemon/src/events-migration.ts`
- Create: `scripts/migrate-events.ts`
- Modify: `packages/daemon/src/index.ts`
- Test: `tests/events-migration.test.ts` (new)

Strict parse (no silent skip); a bad/torn/duplicate line blocks that Thread, leaves it `jsonl`, records `{file,line,byte,reason}`; `--repair-tail` isolates a torn tail to `<file>.torn` in the isolated copy only; SIGKILL resumes; second run no-op; never rewrites/deletes the source.

- [ ] **Step 1: failing tests** (clean, torn tail, duplicate id, malformed middle, kill/resume, rerun).
- [ ] **Step 2: implement.**
- [ ] **Step 3: run** the new test.
- [ ] **Step 4: Commit** `feat(store): import JSONL into the events authority, strictly and resumably`.

---

### Task 6: Health metrics and the isolated drill

**Files:**
- Modify: `packages/daemon/src/daemon.ts` (`metrics()`)
- Create: `docs/superpowers/plans/2026-12-07-p2-drill.md`
- Test: `tests/metrics.test.ts`

Metrics: `authority {jsonl, sqlite}`, `fallbackScans`, `migration {done, total, failed[]}`. (No `exportLagSeq`: JSONL is synchronously double-written this round; that metric waits for the async-export stage.) Drill in a scratch home only: create→assign→deliver→ack→reply→close, cancel, follow-up, exact old-order read, idempotent retry, crash between file write and commit, `reconcileEventsTail`. **Never touch `~/.cafe`.**

- [ ] **Step 1: metric assertions.**
- [ ] **Step 2: implement metrics.**
- [ ] **Step 3: run the drill; paste raw numbers.**
- [ ] **Step 4: run** `npm test`, `npm run typecheck`, `npm run routing:eval`, `npm run build:web`.
- [ ] **Step 5: Commit** `feat(health): expose authority, export lag, fallback scans and migration state`.

---

### Task 7: Integration

- [ ] Full suite on the merge tree.
- [ ] `docs/handoff/handoff.md` Round 84 entry + roadmap Round 84, with measured numbers and the production-switch item open.
- [ ] Merge to local `main` with `--no-ff`, then push (authorized this round).

## Out of scope

- Production `~/.cafe` migration or authority switch (separate confirmation).
- Deleting `journal-index.ts`'s `JournalIndex` class (keep `fileSignature` until Task 2 is proven on a real home).
- C/D real-entry wiring (S8 fixtures only if time permits; otherwise recorded honestly).
- Retiring `journal-witness.ts`.
- Any protocol, TLS, authorization, close-selection change.
- Pushing `readMatchingEvents`'s arbitrary predicate into SQL.