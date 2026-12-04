# Cafe #319 Baseline and Outcome Reads Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the storage baseline say what its fixture actually measures, and remove historical outcome aggregation repeated within a team or channel list request.

**Architecture:** `perf-store.ts` generates deterministic disjoint identities and asserts the index and query results before reporting. `Daemon` keeps one request-local aggregate per list and uses live roster facts where no team statistics are needed. This is not the #321 authority switch.

**Tech Stack:** TypeScript, Node >=22.19, SQLite FTS5, Vitest.

**Spec:** `docs/specs/2026-12-04-cafe-architecture-roadmap.md` — 基线与独立快赢.

## Global Constraints

- No new config, wire schema, storage authority, package or dependency.
- No timing assertion in CI. Keep tests in scratch homes, no model calls.
- Preserve counts, order, hidden-channel policy, roster conflicts, and absence of outcome fields on empty channels. No cross-request cache.

## Review Focus

- Duplicate event IDs must fail before a benchmark verdict, even if one search still succeeds (Task 1).
- The raw scan and FTS both need to find the same known exact result; exclude setup and integrity checks from timing (Task 1).
- Multiple teams and channels must not multiply the outcome aggregate or share counts across channels (Task 2).
- Two rosters on one channel still appear in insertion order and mark conflict; no-thread channel remains listed without outcome fields (Task 2).
- A later request sees updates, and an unrostered hidden channel remains absent from the standard view (Task 2 and existing `channel-hide.test.ts`).

---

### Task 1: Repair the FTS fixture

**Files:** `scripts/perf-store.ts` only. Keep `npm run perf:store` and the JSON report; distinguish `scanned` from actual `indexEvents`.

- [ ] Add assertions that the actual FTS row count and dedupe count are both 40,000. Run `npm run perf:store` and confirm the old 20-row fixture fails with no JSON report.
- [ ] Write 20 unique events per Thread with matching `threadId`/`orderId` and event IDs disjoint across all files. Put a fixed needle at one known final reply. In raw scan and indexed query, require that exact event/Thread/Order hit, not just a nonempty result. Exclude assertions and row-count probes from timed phases and explicitly label the two operations as distinct.
- [ ] Run the script again and verify counts/identity, including no added heartbeat index entries.

### Task 2: Aggregate outcomes once per read

**Files:** `tests/teams-api.test.ts` (contract); `packages/daemon/src/daemon.ts` (`teams()` and `channels()`).

- [ ] Add a scratch Root test with three published teams, two on one channel and one on an empty channel; seed done, cancelled, and failed rows in the first channel and terminal rows in an unrostered second historical channel. Assert exact relevant channel and team lists, `doneThreads = done + cancelled`, separate failed counts, conflict flag on the shared channel, absent counters on empty channel, and at most one `channelOutcomes` call per request. Insert one more result and assert a new read sees it.
- [ ] Run the test before the patch and confirm the old per-team aggregate fails the call count.
- [ ] In `teams()`, get rosters and skip aggregate on the empty list; get outcomes once outside mapping. In `channels()`, group minimal live roster descriptors by channel once instead of building the whole team view. Keep the public outputs/filters as-is and leave `Store` SQL unchanged.
- [ ] Run `npm test -- --maxWorkers=1 tests/teams-api.test.ts tests/store-channel.test.ts tests/channel-hide.test.ts`. Commit reviewed changes after checks, with the required attribution.

### Integration gate

- [ ] Independently review the change set, rerun default `npm test`, root/Web typechecks, offline routing eval, and isolated Web build/install release smoke. Do not replace the local Web build. Update the handoff with the release evidence and next #321 gate before merging/pushing. No live storage migration.
