# Result Projection Correction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reconcile historical and follow-up Thread task status from journal evidence, and expose exact earlier-Order results to CLI users.

**Architecture:** Keep the journal authoritative. Backfill only the derived `finalReplyAt` metadata in synchronous keyset pages during recovery; make Thread-scoped report status depend on the latest Order's work while preserving exact-Order projection; reuse the current `/result` route for CLI output.

**Tech Stack:** TypeScript, Node.js built-in SQLite, Vitest, existing CLI/API.

**Spec:** `docs/superpowers/specs/2026-11-30-result-projection-correction-design.md`

## Global Constraints

- Timestamp evidence remains strict: a final reply must be later than every linked child close.
- Partial child views never prove `done`; a partial view with no visible child returns `unknown` for a nonterminal parent, while a known failed/cancelled parent keeps its terminal status.
- Backfill changes only derived metadata; it adds no journal events and changes no terminal status, report id, reply summary, or child record.
- `projectTaskStatus` remains scoped to one Order; only `projectThreadTaskStatus` uses latest-turn report-owed semantics.
- Same-Host-only `subthread.closed` authority and the round-37 deadline rules do not change.

## Review Focus

- An old journal's last final reply is beyond the bounded `ThreadMeta.replies` preview; test that backfill reads the journal.
- A terminal Order with no final reply must not acquire `finalReplyAt`; test that it remains unchanged.
- A current-turn child closes after the parent's final reply; test that status remains `awaiting_report`.
- A partial child page contains zero visible children; test that a nonterminal parent is `unknown`, a failed/cancelled parent remains terminal, and neither becomes `done`.
- An earlier Order is queried after a follow-up; test that its replies and status do not borrow the latest Order's metadata.

---

### Task 1: Scope Thread report status to the latest turn

**Files:**
- Modify: `packages/protocol/src/index.ts`
- Test: `tests/result-exit.test.ts`
- Test: `tests/cross-turn-task-status.test.ts`

**Interfaces:**
- Consumes: `projectThreadTaskStatus(parent: ThreadMeta, children: ThreadMeta[], partial?: boolean): TaskStatus | undefined`.
- Produces: same signature; latest-turn child work controls `awaiting_report`; a nonterminal `partial=true` view with no visible children returns `unknown`, and known failed/cancelled parents retain their terminal status.

- [x] **Step 1: Write failing protocol projection cases**

Add cases to `tests/result-exit.test.ts`:

- Earlier turn has a closed agent-created child; latest Order has `finalReplyAt` and no child: expect `done`.
- Same setup without a latest final reply: expect `awaiting_report` (preserves current no-final behavior).
- `children=[]` and `partial=true` with a nonterminal parent: expect `unknown`.
- A failed or cancelled parent with `children=[]` and `partial=true` retains its parent status.
- Latest-turn child closes after final reply: expect `awaiting_report`.
- Exact-Order `projectTaskStatus` still uses only its own Order's child evidence.

- [x] **Step 2: Run the focused test and confirm failure**

Run: `npm test -- tests/result-exit.test.ts`
Expected: the new childless-follow-up case returns `awaiting_report` instead of `done`; the partial-empty case returns `undefined` instead of `unknown`.

- [x] **Step 3: Implement latest-turn report-owed logic**

In `projectThreadTaskStatus`, retain the all-turn open-child and partial-view checks. Use the latest Order's linked children for the `agentCreatedWork` fallback. If the latest Order has no agent-created child work, a final answer completes the Thread projection; without a final answer, retain the existing `awaiting_report` outcome where earlier linked work is still outstanding. Return `unknown` for a partial child view with no visible children.

- [x] **Step 4: Run focused status tests**

Run: `npm test -- tests/result-exit.test.ts tests/cross-turn-task-status.test.ts tests/web-task-status.test.ts`
Expected: all tests pass; the early-final/late-child counterexample remains in `awaiting_report`.

- [x] **Step 5: Commit the projection correction**

```bash
git add packages/protocol/src/index.ts tests/result-exit.test.ts tests/cross-turn-task-status.test.ts
git commit -m "fix(protocol): scope awaiting report to latest turn"
```

---

### Task 2: Backfill historical final-reply timestamps

**Files:**
- Modify: `packages/daemon/src/store.ts`
- Modify: `packages/daemon/src/daemon.ts`
- Modify: `packages/daemon/src/server.ts` (only if health response is assembled here)
- Test: `tests/final-reply-backfill.test.ts`
- Test: `tests/store.test.ts`

**Interfaces:**
- Produces: `Store.terminalThreadsPage(limit: number, after?: { createdAt: number; threadId: string }): ThreadMeta[]`, ordered by `(created_at, thread_id)` and containing terminal rows only.
- Produces: a read-only health field `finalReplyAtBackfilled: number`, counting metadata rows repaired during this daemon start.

- [x] **Step 1: Add a Store pagination test**

Test that terminal metadata pages use stable `(createdAt, threadId)` order, do not repeat a row across pages, and exclude nonterminal rows.

- [x] **Step 2: Run the focused Store test and confirm failure**

Run: `npm test -- tests/store.test.ts`
Expected: the terminal-page method is absent and the new test fails.

- [x] **Step 3: Implement `terminalThreadsPage`**

Use a keyset predicate over `created_at` and `thread_id`; cap page size using the existing Store conventions. Return parsed ThreadMeta rows. Keep the page method synchronous.

- [x] **Step 4: Add recovery backfill tests**

Create terminal Thread fixtures in a scratch home before the daemon starts. Assert the first daemon startup sets the exact journal timestamp, increments the backfill count, does not append an event, and leaves status/reports/replies unchanged. Restart the daemon from the same home and assert the count is zero. Add a terminal Thread with no final reply and assert its metadata remains unchanged. Add an early-final/late-child example and assert it remains `awaiting_report` after backfill. Put these daemon integration cases in `tests/final-reply-backfill.test.ts`.

- [x] **Step 5: Run the focused recovery tests and confirm failure**

Run: `npm test -- tests/final-reply-backfill.test.ts`
Expected: historical metadata remains missing `finalReplyAt` and the counter is absent.

- [x] **Step 6: Implement synchronous recovery backfill and health count**

After unfinished Order recovery, synchronously page terminal metadata, read each candidate's current Order journal with `readOrderEvents`, and use `orderReplyView` to find its latest final reply. Before writing, merge with the current `this.metas` row if present. Write only rows whose `finalReplyAt` is absent and whose journal contains a final reply. Initialize the count to zero per daemon process, increment it for each metadata row written during startup recovery, and expose it from `/api/health`.

- [x] **Step 7: Run Store, recovery, and health tests**

Run: `npm test -- tests/store.test.ts tests/final-reply-backfill.test.ts`
Expected: all tests pass; the first daemon startup repairs eligible rows, a restart reports zero, and no journal event is added.

- [x] **Step 8: Commit the historical backfill**

```bash
git add packages/daemon/src/store.ts packages/daemon/src/daemon.ts packages/daemon/src/server.ts tests/store.test.ts tests/final-reply-backfill.test.ts
git commit -m "fix(daemon): backfill historical final replies"
```

---

### Task 3: Show an exact Order's result from `cafe thread`

**Files:**
- Modify: `packages/daemon/src/daemon.ts`
- Modify: `packages/cli/src/main.ts`
- Test: `tests/cli.test.ts`
- Test: `tests/result-closure.test.ts`
- Test: `tests/escalate.test.ts`

**Interfaces:**
- Extends: `Daemon.orderResult(threadId, orderId)` and `GET /api/threads/:id/result?orderId=...` with that Order's final replies, while preserving `taskStatus` and `reports`.
- Adds: `cafe thread <threadId> --order <orderId>`; JSON output includes `threadId`, `orderId`, `taskStatus`, `replies`, and `reports`.

- [x] **Step 1: Write failing CLI and API cases**

Create a two-turn Thread with distinct final replies and task results. Assert `cafe thread <id> --order <firstOrderId> --json` returns only the first Order's reply and its exact task status, while the ordinary Thread view still represents the latest turn. Assert plain output labels the selected Order and its status.

- [x] **Step 2: Run focused tests and confirm failure**

Run: `npm test -- tests/cli.test.ts tests/result-closure.test.ts`
Expected: the CLI rejects `--order` and the API response has no reply list.

- [x] **Step 3: Extend the exact-Order result payload**

In `orderResult`, read that Order's journal and return its final replies (`agentId`, resolved address when available, text, timestamp, optional source) alongside the existing exact `taskStatus` and reports. Do not use `ThreadMeta.replies` for an earlier Order.

- [x] **Step 4: Add `cafe thread --order` output**

Add the `--order <orderId>` option to the thread command. Reuse `/api/threads/:id/result`; print the exact Order's replies, reports, `finalReplyAt` when present, and task status. In `--json` mode return the stable shape defined above. Keep existing `--children`, pagination, download, and delete paths unchanged; reject mutually exclusive option combinations clearly.

- [x] **Step 5: Run focused CLI and result tests**

Run: `npm test -- tests/cli.test.ts tests/result-closure.test.ts tests/result-exit.test.ts tests/escalate.test.ts`
Expected: all tests pass and historical Order output is independent of the latest turn.

- [x] **Step 6: Commit exact-Order CLI results**

```bash
git add packages/daemon/src/daemon.ts packages/cli/src/main.ts tests/cli.test.ts tests/result-closure.test.ts tests/escalate.test.ts docs/superpowers/plans/2026-11-30-result-projection-correction.md
git commit -m "feat(cli): show exact thread order results"
```
