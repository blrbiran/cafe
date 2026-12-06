# Cafe Kernel Extraction Round 81 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extract the first actual kernel rules from Daemon and eliminate duplicate stream ownership without changing the behavior contract.

**Architecture:** Extract explicit domain functions first, keeping the Daemon as the state/IO owner. Independently consolidate HTTP SSE lifecycle and evaluate a bounded exact-event reader.

**Tech Stack:** TypeScript, Node 22+, Vitest, JSONL, node:sqlite.

**Spec:** [Reviewed Round 81 design](../specs/2026-12-06-cafe-kernel-extraction-round81-design.md).

## Global Constraints

- No persistence, protocol, authority, authentication or TLS change. JSONL remains authoritative. No new C/D production wiring.
- Preserve independent fault tests; separate fixture moves from deletions. No runtime feature knob for refactors.
- No persistent index, production migration, real Model calls, or release. Push only the verified local integration to authorized `origin/main`.

## Review Focus

- Heartbeat activity is not content; eviction and object identity stay stable across follow-up.
- Notice with no targets does not settle early; pending and acked both prevent ordinary settlement.
- Authority needs the exact origin and reply; failed predicates must not trigger a new I/O read or change error order.
- A response lost during replay releases both endpoints' counts and timers, without dropping a closing frame on normal end.
- An exact-event index is a pointer cache, not proof; malformed and changed journals use the scan.

---

### Task 1: Domain projection, close and evidence (G1–G4)

**Files:** `packages/daemon/src/domain/{thread-view,thread-state,settlement,assignment-evidence}.ts`, `packages/daemon/src/daemon.ts`, `tests/{architecture-boundaries,thread-state,settlement,assignment-evidence}.test.ts`.

- [ ] Add deterministic `updateMeta` characterization: one meta instance through create, route, ack, heartbeat, reply, close and follow-up; check it stays the same object, activity precedes eviction, heartbeat does not move content, late old event cannot change active result.
- [ ] Run characterization against the old path; pass. Require nonempty domain and explicit import checks; before extraction expect missing domain to fail.
- [ ] Implement `clipThreadSummary(state: ThreadMeta): ThreadMeta`, `reportPreview(env, report, afterCancel, address?)`, `isContentActivity(event)`, and `applyThreadState(meta, env, addressOf): void` (in-place). Keep init, Map, activity, eviction and knownOrders order in adapter. Keep clarification/mirror derivation there.
- [ ] Add table tests; expect missing module RED then implement `isPendingTarget(state)` and `settledStatus(kind, targets: ReadonlyMap<...>, replied)`; wire `maybeClose`, share pending predicate with grace/deadline without changing effects.
- [ ] Add table tests for owner Host, final source and exact assignment; expect missing module RED then implement and wire matching predicates in the original positions; keep failure codes and lazy read scopes.
- [ ] GREEN: `npm run typecheck`; test new suites and `{cache-bounds,summary-truncation,thread-summary,deadline-progress,order-authority-baseline,strict-assignment-relay,clarification-restart}.test.ts`. Commit after diff review.

### Task 2: SSE shared lifecycle (G7)

**Files:** `packages/daemon/src/server.ts`, `tests/sse-backpressure.test.ts`.

- [ ] Add both-endpoint disconnect-during-blocked-replay test: no listener/count left, writer drain removed, late close idempotent. Add normal terminal-drain control. Existing intended behavior may be green before extraction.
- [ ] Implement internal `openSse(daemon, req, res)` with `writer`, `finished`, `subscribe(listener)`, `detach()`; close handler detaches and closes writer; helper starts ping at subscription and retains per-handler replay timing. Keep response headers, cursor filters and `endAfterDrain` ordering.
- [ ] GREEN: `npm test -- tests/sse-backpressure.test.ts tests/sse-writer.test.ts tests/sse-slow-reader-baseline.test.ts tests/events.test.ts tests/cli-follow.test.ts`. Commit after diff review.

### Task 3: Exact event lookup (G6, gated)

**Files:** `packages/daemon/src/{store,journal-index,daemon}.ts`, `tests/store-journal-index.test.ts`, existing `scripts/perf-query-recovery.ts` or a narrow companion.

- [ ] Add tests for `Store.findEventById(file, eventId)`, exact newest append result, I/O doubt and bounded warm read vs index disabled; expect RED. Exercise all G6 shapes in spec.
- [ ] Implement bounded `byEventId` offset lookup with current signature on read back and append; invalid/ambiguous contents use unchanged `findLastEvent`. Use only for simple existing event-ID predicates.
- [ ] GREEN: focused Store/authority suite, typecheck, 100/10,000/100,000-event fixture arms with separate cold and warm claims. If evidence is insufficient, keep old path and record remaining acceptance instead of shipping unverified behavior.

### Task 4: Fixture moves and closing cleanup (G8/G9)

**Files:** internal unreferenced declaration(s) only; test fixture(s), `tests/extension-freshness.test.ts`; handoff ledger entry.

- [ ] Check package/re-export/scripts symbol references and drop only demonstrably unused or internal exports. Reuse matching CLI or daemon fixture without changing Home, cwd, process or observation semantics.
- [ ] After moves pass, delete the repeated freshness assertion (keep the first and member/reconnect observations); record replacement evidence. Run focused tests and commit after diff review.

### Task 5: Review, integration and handoff (G10)

- [ ] Independent implementation review; resolve verified findings. Run typecheck, full suite, Web check/build in isolated output, routing eval, and isolated package smoke if available. Do not merge on failed verification.
- [ ] Record #319 open and precise delivered/remaining scope in roadmap and handoff; #321/#323 remain open. No hardcoded current HEAD or external ledger changes.
- [ ] Check actual remote ref, locally merge the verified branch into `main`, rerun release-independent verification on the merged tree, push ordinary fast-forward to `origin/main` and verify its ref. Preserve feature branch. Chat-only numbered handoff summary.

**Separate candidates:** G5/W1.3 needs exact selection/rebuild/write-cost proof; C/D positive TLS and real-entry request proofs remain gates. No delivery/roster application extraction or K-stage retirement is implied by this plan.

## Execution record

- Task 1: legacy state characterization passed before extraction; new guard/settlement/evidence modules missing produced RED; after extraction, typecheck and 47 assertions in 11 files passed. Ruling: use a deterministic in-place characterization, not a generated JSON golden — object identity and ordering are part of the contract and JSON cannot describe them.
- Task 2: both endpoints already clean up after disconnect and flush a terminal frame; the new cases passed on both trees. Post-extraction, 46 tests across 6 files passed. Ruling: code duplication alone does not imply a behavior bug; use green-to-green characterization rather than invent a failure.
- Task 3: RED for four missing point-lookup cases; focused suite passed 60 tests in 7 files. The measured lookup is exact event ID only; no order-history rewrite. One warm sample set at 10,000 rows read one line/64 KiB of actual I/O per hit; a 100,000-row file exceeded the 8 MiB cap and used the old scan.
- Task 4: 36 passed with 2 default skips for the type/CLI fixture changes; 10 passed after removal of one truly duplicate freshness assertion. Ruling: keep specialized waiting and restart fixtures with different observations or config lifetimes. The retained identical freshness assertion, the member input comparison, and reconnect integration remain the test owners.
- Task 5: two independent implementation readers split domain/SSE versus Store/index. Domain/SSE found no blocking behavior difference. Store reader found a stale-negative window: fixture append after `get()` reproduced false absence, then final signature recheck restored the legacy scan (RED→GREEN, 48 focused tests). Ruling: retain the bounded ID map for this measured use, but the file-byte budget is not a heap measurement; profile the added per-event key overhead under mixed load. Full verification and integration evidence are in the latest handoff.
