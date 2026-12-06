# Round 83 Implementation Plan — Store Track (OrderFacts + Projection)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the 53 anonymous journal reads in the daemon into a small set of named, index-backed fact queries, then back them with a derived SQLite projection so exact lookups stop costing O(journal bytes). No protocol, authorization, close-selection or persistence-format change.

**Architecture:** A new `OrderFacts` port in `packages/daemon/src/order-facts.ts` that answers named questions (`creation`, `finalReply`, `delivery`, `resultMarkers`, `reportExists`, …). Stage 1 implements it by translating the existing scans 1:1 (a pure refactor). Stage 2 adds a derived projection table written in the same synchronous call as the journal append, and switches the port to it with the scan kept as a fail-closed fallback. Every stage keeps one behavior-fixing fixture as its control arm.

**Tech Stack:** TypeScript (Node ≥ 22.19, type stripping), `node:sqlite` (DatabaseSync, WAL), `node:fs`, vitest.

**Spec:** `docs/superpowers/specs/2026-12-06-cafe-architecture-master-plan-v3-design.md`

## Global Constraints

- JSONL remains the event authority. The projection is derived, disposable, and never the final evidence for authorization.
- No change to: protocol, TLS trust, authorization rules, close-selection semantics, persistence format, startup order.
- The projection may only be written **after** a successful journal append, in the same synchronous call. A projection newer than the journal is a bug, not a speedup.
- Every doubt (signature mismatch, offset not a line start, unparsable line, stale marker) falls back to the original scan.
- Named queries must be expressible as indexed lookups; a generic `findLast(orderId, predicate)` may remain only when narrowed by orderId and annotated with why no named query fits.
- Commit after each task. Run the full suite before the integration step.
- Do not push until the end-of-round step; this round has one authorized push.

## Review Focus (from the independent spec review)

- Every append path must be accounted for: `Store.appendEvent` (the only `appendFileSync`), `commitPendingEvents` (calls `appendEvent`), and Root relay/catch-up (`recordEvent` → `appendEvent` on the receiving daemon). **`journal-witness.appendWitnessedFrame` is a second session-file writer** (`journal-witness.ts:193/208`) and C/D plan to route `order.created` through it; the projection is only guaranteed for `appendEvent`, so that path must be folded in or the projection disabled first.
- Staleness is a `dev:ino:size:mtime:ctime` signature, not `size` alone: same-size replacement, in-place rewrite and truncate-then-rewrite must all be detected and fall back to the scan.
- `OrderFacts` covers only last-wins reads (18 `findLastEvent` sites). `readOrderEvents` (13), paging, and the SSE tail stay on the journal and are not in this interface.
- Prune deletes journal files (`store.ts` prune): a projection row whose file is gone must not answer "no such Order" as if it were evidence.
- An older `~/.cafe/cafe.db` opened by the new code must migrate without a manual step, and must not lose rows it cannot derive yet.
- Threads larger than the 8 MiB journal-index cap (measured: 100,000 events / 21 MB → 103 ms per assignment lookup) are exactly the ones the projection must fix.

---

### Task 1: The `OrderFacts` port with a scan implementation

**Files:**
- Create: `packages/daemon/src/order-facts.ts`
- Create: `tests/order-facts.test.ts`
- Modify: `packages/daemon/src/store.ts` (expose the primitives the port needs; do not delete the existing methods)

**Interfaces:**
```ts
export interface OrderResultMarkers { reported: boolean; finalReplyAt?: number }

export interface OrderFacts {
  /** The newest creation for this Order (`order.created` or `order.replaced` creating it). */
  creation(file: string, orderId: string): ThreadEnvelope | undefined;
  /** The newest `order.replaced` whose `previousOrderId` is this Order. */
  replacementOf(file: string, orderId: string): ThreadEnvelope | undefined;
  /** The last appended final reply for this Order, in append order. `at` may be 0. */
  finalReply(file: string, orderId: string): ThreadEnvelope | undefined;
  /** Reported marker and last final `at`, over one pass. */
  resultMarkers(file: string, orderId: string): OrderResultMarkers;
  /** The last durable close of exactly this Order. */
  close(file: string, orderId: string): ThreadEnvelope | undefined;
  /** The last `order.delivered` for (orderId, agentId, host), optionally protected-identity only. */
  delivery(file: string, orderId: string, agentId: string, host: string, protectedIdentity?: boolean): ThreadEnvelope | undefined;
  /** The last clarified answer creation in this Thread; `host` narrows it only where the caller did. */
  clarificationAnswer(file: string, host?: string): ThreadEnvelope | undefined;
  /** Whether an identical `order.reported` already exists (agent, text, optional source). */
  reportExists(file: string, orderId: string, agentId: string, text: string, source?: "operator"): ThreadEnvelope | undefined;
  /** The last operator override marking `final` for this agent. */
  overridden(file: string, orderId: string, agentId: string): ThreadEnvelope | undefined;
  /** Whether a child Thread was already closed into this parent. */
  childClosed(file: string, childThreadId: string): ThreadEnvelope | undefined;
}
```

- [ ] **Step 1: Write the failing fixture tests**

`tests/order-facts.test.ts` builds raw journal bytes (a `jsonl(events)` helper, same style as `tests/store-journal-index.test.ts`) and asserts each named query against a hand-computed expectation. Cover for every query:
1. hit, miss, and "only a later Order matches" (must not leak across Orders);
2. a replacement chain `o1 → o2 → o3` for `creation` and `replacementOf`;
3. `finalReply` when the final reply has `at: 0` and when a later non-final reply follows;
4. `resultMarkers` returning `{reported, finalReplyAt}` in one call, including a journal with only one of the two;
5. `delivery` distinguishing `protectedIdentity` true/false, and same agentId on two hosts;
6. `clarificationAnswer` ignoring another Host's answer;
7. a torn final line without LF and a malformed line in the middle.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run tests/order-facts.test.ts`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement the scan adapter**

One class `ScanOrderFacts implements OrderFacts`, constructor takes the `Store`. Each method delegates to the existing `Store` primitives (`findLastEvent`, `readOrderResultMarkers`, `readOrderClose`) with the predicate copied **exactly** from the corresponding `daemon.ts` call site. Keep the predicates in one place so Task 2 can point at them.

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run tests/order-facts.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/order-facts.ts tests/order-facts.test.ts
git commit -m "feat(store): add the named OrderFacts port with a scan implementation"
```

---

### Task 2: Repoint the daemon's 18 `findLastEvent` call sites

**Files:**
- Modify: `packages/daemon/src/daemon.ts`
- Modify: `tests/result-closure.test.ts` (Ruling 4 replacement)
- Test: the full suite

**Design details:**
- Add `private readonly facts: OrderFacts` to `Daemon`, constructed with `this.store`.
- Replace each `this.store.findLastEvent(file, predicate)` with the matching `this.facts.*` call, preserving argument order and the file argument's source (`meta.file`, `parentMeta.file`, …). Refer to spec §10 for the line-by-line mapping.
- Where a call site needs a value the port does not expose, extend the port (never inline a new anonymous predicate in `daemon.ts`).
- Replace `tests/result-closure.test.ts`'s `expect(lastEvent).not.toHaveBeenCalled()` (a spy on a helper name) with the read-work counter form: assert the store's `readLines`/`readBytes` did not grow with unrelated history, plus `resultMarkers` called once. This is Ruling 4's fix: pin the work, not the helper.

- [ ] **Step 1: Replace call sites in batches** — reply path (1600, 7672), creation path (4219, 4314, 4443, 4803, 6138, 6650), delivery (6236, 6254, 6579), clarification (6119, 6772, 8597), result (6986), child (5650), override (6573), proof (6109).

- [ ] **Step 2: Run the full suite after each batch**

Run: `npm test`
Expected: 287 files pass (or the exact baseline), 2 default skips.

- [ ] **Step 3: Commit** (three commits, one per batch group, so a regression bisects cleanly)

---

### Task 3: Derive the projection table

**Files:**
- Create: `packages/daemon/src/order-projection.ts`
- Modify: `packages/daemon/src/store.ts` (`initialize()` schema; `appendEvent` tail)
- Test: `tests/order-projection.test.ts`

**Schema:**
```sql
CREATE TABLE IF NOT EXISTS order_facts (
  order_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  host TEXT,
  creation_event_id TEXT, creation_at INTEGER,
  final_reply_event_id TEXT, final_reply_at INTEGER,
  has_report INTEGER NOT NULL DEFAULT 0,
  close_event_id TEXT, close_status TEXT, close_at INTEGER,
  replaced_by_event_id TEXT, replaced_by_order_id TEXT
);
CREATE INDEX IF NOT EXISTS order_facts_thread ON order_facts(thread_id);
CREATE TABLE IF NOT EXISTS order_deliveries (
  order_id TEXT NOT NULL, agent_id TEXT NOT NULL, host TEXT NOT NULL,
  delivered_event_id TEXT, delivered_at INTEGER, protected INTEGER NOT NULL DEFAULT 0,
  last_reply_event_id TEXT, last_reply_at INTEGER,
  PRIMARY KEY(order_id, agent_id, host)
);
CREATE TABLE IF NOT EXISTS thread_journal (
  thread_id TEXT PRIMARY KEY, file TEXT NOT NULL,
  appended_bytes INTEGER NOT NULL, lines INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
-- childClosed() keys on the CHILD thread id, which lives inside `subthread.closed` and is not the
-- envelope's own threadId, so it needs its own table (an index on order_facts cannot serve it).
CREATE TABLE IF NOT EXISTS subthread_closed (
  child_thread_id TEXT PRIMARY KEY, parent_thread_id TEXT NOT NULL,
  event_id TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS projection_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
```
Migration: `CREATE TABLE IF NOT EXISTS` only. On open, if `projection_meta['schema']` is absent, rows are simply absent and every read falls back to the scan — no manual step, no data loss.

- [ ] **Step 1: Write the failing tests**

1. `appendEvent` of a create/assign/reply/report/close sequence leaves `order_facts` matching a hand-computed fold.
2. A replacement `o1 → o2` sets `o1.replaced_by_order_id` and creates `o2`.
3. `deliveries` records `protectedIdentity` and updates the last reply.
4. `thread_journal.appended_bytes` equals the file size after each append.
5. Appending to a file **not** produced by this Store (external `appendFileSync`) marks the thread stale on the next read.
6. `rebuildOrderProjection(file, threadId)` reproduces the same rows from journal bytes alone.
7. A `prune` of the Thread removes its projection rows.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run tests/order-projection.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the fold and hook it into `appendEvent`**

After the existing append succeeds and before `appendEvent` returns, apply `applyOrderFact(env)` inside the same synchronous call. Every statement uses `INSERT … ON CONFLICT DO UPDATE` so replay is idempotent. Wrap the fact writes for one event in a single `BEGIN/COMMIT` only if a failure mid-fold would leave a half-row; otherwise rely on per-statement atomicity and the `appended_bytes` marker.

- [ ] **Step 4: Run to verify pass**

Run: `npx vitest run tests/order-projection.test.ts tests/store.test.ts tests/store-journal-index.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/order-projection.ts packages/daemon/src/store.ts tests/order-projection.test.ts
git commit -m "feat(store): derive an order-facts projection alongside each journal append"
```

---

### Task 3b: Funnel the witness writer (if it is wired) — hard gate

**Files:**
- Modify: `packages/daemon/src/journal-witness.ts` and/or the caller that will replace `appendEvent` for `order.created`
- Test: `tests/order-projection.test.ts`

**Design details:** Confirm by grep whether any production path calls `appendWitnessedFrame`. If none, record that in the task's commit message and skip. If one exists (or is added in the same round), it must upsert the projection too — otherwise a created Order is invisible to `OrderFacts` forever.

- [ ] **Step 1:** `grep -rn "appendWitnessedFrame" packages/` — record the result.
- [ ] **Step 2:** If wired, either route it through `appendEvent`'s fold or delete the projection's claim for that path and fail closed. Write the failing test first.

---

### Task 4: Prove the crash window (append without fold)

**Files:**
- Test: `tests/order-projection-crash.test.ts`

**Design details:** Use a `Store` subclass or an injected hook that throws **after** the file append and **before** `applyOrderFact`. Assert:
1. the journal contains the line;
2. `thread_journal.appended_bytes < fileSize` (stale marker);
3. the next `facts.*` read falls back to the scan and answers correctly;
4. a reopen + `rebuildOrderProjection` repairs the row;
5. re-running the rebuild is idempotent;
6. a same-size in-place rewrite of the journal invalidates the thread (signature differs, size equal);
7. a `renameSync` over the journal with a different inode invalidates it;
8. `prune`/`deleteThreads` removes the projection rows and a rebuild does not resurrect them for a missing file.

- [ ] **Step 1: Write the failing test**, run it (fails because the stale marker is not consulted yet), then implement the stale check in the projection path.
- [ ] **Step 2: Run**: `npx vitest run tests/order-projection-crash.test.ts`
- [ ] **Step 3: Commit**: `test(store): prove the append-without-fold crash window`

---

### Task 5: Switch `OrderFacts` to the projection with a fail-closed fallback

**Files:**
- Modify: `packages/daemon/src/order-facts.ts` (add `ProjectionOrderFacts`)
- Modify: `packages/daemon/src/daemon.ts` (construct `ProjectionOrderFacts`)
- Test: `tests/order-facts.test.ts` (run the same fixture table against both implementations)

**Design details:**
- `ProjectionOrderFacts` answers each named query from the projection when the thread is not stale, and asserts the answer against the journal only in `--verify` test mode.
- Every query that needs a full envelope (e.g. the whole creation) reads the journal **at the offset the projection points to**, then verifies `eventId` matches. A mismatch is a doubt → full scan.
- Keep `ScanOrderFacts` exported; a Store option `orderFacts: "scan" | "projection"` selects, defaulting to `"projection"` once Task 6 proves equivalence.

- [ ] **Step 1: Run the S1 fixture table against both implementations** — a parameterized `describe.each([ScanOrderFacts, ProjectionOrderFacts])`.
- [ ] **Step 2: Run** the fixture suite plus `npm test`.
- [ ] **Step 3: Commit**: `perf(store): answer named OrderFacts from the projection`

---

### Task 6: Remove the history-linear write check

**Files:**
- Modify: `packages/daemon/src/store.ts` (`appendEvent` conflict check)
- Test: `tests/order-facts.test.ts` (conflict cases)

**Design details:** The assignment conflict check currently calls `getOrderAssignment`, which answers from the journal index when warm and only full-reads on a miss or doubt. Replace with `INSERT … ON CONFLICT(assignment_id)`-style detection against `order_deliveries`/a new `order_assignments(assignment_id PK, order_id, body_hash)` table, then read back and compare `bodyHash`. Same-ID-same-body passes; same-ID-different-body throws the same error text `assignment ID conflict: <id>`. Ambiguity across two different candidates keeps throwing the existing `assignment ID is ambiguous within Order …`.

- [ ] **Step 1: Write the failing equivalence tests** (same ID same content, same ID different content, ambiguous duplicate lines, missing).
- [ ] **Step 2: Implement**, keeping the old path behind `orderFacts: "scan"`.
- [ ] **Step 3: Measure** with `node scripts/perf-query-recovery.ts` and record the before/after in the commit body. Do not claim a system-wide speedup.
- [ ] **Step 4: Commit**: `perf(store): check assignment conflicts by index, not by scanning the journal`

---

### Task 7: Full verification and integration

- [ ] **Step 1:** `npm test` (full), `npm run typecheck`, `npm run routing:eval`, `npm run build:web`.
- [ ] **Step 2:** `npm run test:release` if any package path changed.
- [ ] **Step 3:** Restart the local Root (`cafe daemon stop && cafe daemon start`), confirm `cafe doctor` and `/api/health`.
- [ ] **Step 4:** Update `docs/handoff/handoff.md` (Round 83 entry) and the roadmap's Round 83 section.
- [ ] **Step 5:** Merge to local `main` with `--no-ff`, rerun the full suite on the merge tree, then push (authorized for this round).

## Out of scope for this plan

- S6 (bounded startup backfill), S7 (retirement of journal index/witness), S8 (C/D via transactions), S9 (isolated SQLite authority drill) — each gets its own plan once S1–S5 land.
- Any change to `server.ts` SSE, Supervisor, roster, CLI, Web.
---

## Execution record (2026-12-06)

### Task 1 — done

`packages/daemon/src/order-facts.ts` + `tests/order-facts.test.ts` (22 cases, one table). Committed `5a1b508`.

Findings while building it:

- Node's type stripping rejects TypeScript parameter properties (`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`), so the Store field is declared and assigned in full. Any new class in this repo has the same constraint.
- The operator report duplicate predicate never checked `agentId`; the port first demanded one and would have silently narrowed the match. `reportExists` now takes `{ agentId?, source? }`.
- The inbound evidence check filters six fields at once, so it got its own `deliveryEvidence(filter)` rather than being forced into the narrower `delivery()`.
- The fixture caught a test-side bug (reading `.text` off the envelope instead of `envelope.event`), which is exactly why the fixture exists before the projection.

### Task 2 — done

All 18 `findLastEvent` sites in `daemon.ts` now call `OrderFacts`; `grep -c "this.store.findLastEvent" packages/daemon/src/daemon.ts` is 0. Committed in four batches (`ea183ce`, `dfbc891`, `be10262`, `3b95348`) so a regression bisects to one predicate family. Full suite after the last batch: **288 files, 1,789 passed, 2 default skips** (baseline before this round: 287 / 1,766 / 2).

### Task 3b gate — checked, skipped

`grep -rn "appendWitnessedFrame" packages/` finds no production caller (only `journal-witness.ts` itself, tests, and `tests/fixtures/k1b-*`). The projection's single-writer scope therefore covers the whole production write path today. **Before C/D routes `order.created` through the witness writer, Task 3b must be revisited.**

### Deferred, recorded

- `readOrderClose` (every inbound event) and `missingAssignmentEvidence` are the next hot reads after the 18; they are not in `OrderFacts` and need their own slice.
- `journal-index.ts`, `confirmAssignmentAppend`, `pending_events` and `noLock` stay until P2 (spec §5 R4 depends on the index counters).
