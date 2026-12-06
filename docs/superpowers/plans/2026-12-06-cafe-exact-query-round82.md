# Cafe #319 Round 82 — exact result query and bounded markers

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the exact-Order result assembly out of `Daemon` into a tested domain function, and collapse the two history-marker reverse scans that run per exact read into one, without changing any externally visible behavior.

**Architecture:** `domain/order-result.ts` becomes a pure assembler that takes already-authorized facts and lazily executed callbacks. `Daemon.readOrderResult` stays the adapter: it resolves the meta (with catch-up and source binding), then passes children, registry address and decline address as callbacks. `Store.readOrderResultMarkers` reads one journal snapshot once and returns the two marker facts the adapter merges. Journal index stats become visible on `/api/health.metrics` for unattended monitoring.

**Tech Stack:** TypeScript (node type-stripping, Node ≥ 22.18), Vitest, JSONL journals, node:sqlite.

**Spec:** [Reviewed Round 82 design](../specs/2026-12-06-cafe-exact-query-round82-design.md)

## Global Constraints

- JSONL remains the event authority. No schema, protocol, TLS, authorization, persistence-format or version change. No real create/follow-up/replacement wiring (C/D gates stay closed).
- The domain file may import only `@cafe/protocol`, `../bounded.ts` and sibling `./*.ts` modules (asserted by `tests/architecture-boundaries.test.ts`). No `Daemon`, `Store`, `Peer`, `node:fs`.
- Keep these behaviors exactly: reply address comes from the live registry only (no recorded-address fallback); decline address resolves registry-then-recorded from the **authorized** meta; `declines` is built only when the caller is authorized; `started` is kept only when `unavailable` is true and `started` is boolean; the last final reply's `at` (not the max timestamp) is `finalReplyAt`; a replaced old Order reads `cancelled`; late reports are kept.
- `finalReplyAt` falls back to `meta.finalReplyAt` when the result window has no final, and that value still feeds `taskStatus`. A window final whose `at` is `0` wins over the metadata value (`0` is not missing).
- After catch-up, re-resolve the meta: `undefined` keeps the pre-await meta; a defined meta with a different `file` stops before any `readOrderEvents` call. The initial lookup's authorized-file mismatch likewise stops before reading.
- Merge parity is defined against one fixed journal snapshot. The merged marker scan observes one file size; the old path could see an append between its two opens. Record that difference; do not claim byte-identical freshness.
- Run `npm test`/`npm run typecheck` on Node 22 (`PATH="$HOME/.nvm/versions/node/v22.23.4/bin:$PATH"`). One commit per task; do not push until the final task.

## Review Focus

1. A reply's `address` in the result must disappear when the agent has left the registry — the result must never resurrect a recorded address for replies (that fallback exists only for declines).
2. A historical Order with a repeated creation later in the journal must not let the result window show a `cancelled`/late close that belongs to the newer creation; markers must not either.
3. `finalReplyAt: 0` from the window, and meta fallback when the window has no final, both must keep `taskStatus` correct (the `awaiting_report`/`done` divergence is already proven by `perf-task-fanout-exact.ts`).
4. An unauthorized or mismatched-file read must perform zero journal reads (already asserted once; extend to the post-catch-up branches).
5. One merged marker scan must not change results on a torn tail, malformed line, or file with no trailing LF.

---

### Task 1: Domain result projection

**Files:**
- Create: `packages/daemon/src/domain/order-result.ts`
- Create: `tests/order-result-projection.test.ts`
- Modify: `packages/daemon/src/daemon.ts:8456-8490` (delegate to the new function; keep adapter logic)

**Interfaces:**
- Consumes: `orderReplyView`, `projectTaskStatus`, `recordedAddresses`, `ThreadEnvelope`, `ThreadMeta` from `@cafe/protocol`.
- Produces:
  ```ts
  export interface OrderResultCallbacks {
    /** Linked children of exactly this Order, in the caller's existing selection/order. */
    children(): ThreadMeta[];
    /** Live registry address for a replier, or undefined. */
    replyAddress(agentId: string): string | undefined;
  }
  export interface OrderResultDeclineAddress {
    (agentId: string, meta: ThreadMeta): { address?: string };
  }
  export function projectOrderResult(args: {
    threadId: string;
    orderId: string;
    meta: ThreadMeta;
    events: ThreadEnvelope[];
    /** Authorized meta enables declines; its file is also the address-fallback source. */
    authorized?: ThreadMeta;
    children: () => ThreadMeta[];
    replyAddress: (agentId: string) => string | undefined;
    declineAddress: (agentId: string, meta: ThreadMeta) => { address?: string };
  }): { result: {...}; declines: [...] };
  ```

- [ ] **Step 1: Write the failing projection test** in `tests/order-result-projection.test.ts`

Use a local `env(orderId, at, event)` helper building `ThreadEnvelope`s. Cover, each as its own `it`:
  - two finals at `at` 30 then 20 (out of order) → `finalReplyAt` is `20` (append order, not max), `replies` in append order;
  - `replyAddress` returns a value for one agent and `undefined` for another → only the first reply carries `address`;
  - no final in `events`, `meta.finalReplyAt = 7` → `finalReplyAt === 7`; and `meta` with no field → result has `finalReplyAt: undefined`;
  - a final with `at: 0` while `meta.finalReplyAt = 7` → `finalReplyAt === 0`;
  - `authorized` provided → declines include `{agentId, reason}`; `unavailable: true, started: false` keeps `started: false`; `unavailable` absent → no `started`/`unavailable` keys; `unavailable: true` without boolean `started` → no `started` key;
  - `authorized` undefined → `declines === []`;
  - no `order.created`/`order.replaced` for the order in `events` → result has no `order` key; one present → `{ from: address, body }`;
  - `children` callback returns rows → `taskStatus` equals `projectTaskStatus({...meta, finalReplyAt}, rows, false)`; callback invoked exactly once (count).

- [ ] **Step 2: Run it, expect failure**

Run: `PATH="$HOME/.nvm/versions/node/v22.23.4/bin:$PATH" npx vitest run tests/order-result-projection.test.ts`
Expected: FAIL — cannot resolve `../packages/daemon/src/domain/order-result.ts`.

- [ ] **Step 3: Implement `projectOrderResult`**

Move the body of `daemon.ts` `readOrderResult` lines 8467-8489 verbatim in meaning: build `replies` from `events` via `orderReplyView`, using `args.replyAddress(reply.agentId)`; `reports` from `order.reported`; `finalReplyAt = replies.at(-1)?.at ?? meta.finalReplyAt` (note `.at(-1)?.at` yields `0` correctly — do not use `||`); `taskStatus` from `args.children()`; `order` from the matching create/replace event; `declines` only when `authorized`, using `args.declineAddress(agentId, authorized)`. Return `{ result, declines }`. No imports beyond protocol and siblings.

- [ ] **Step 4: Wire the adapter**

In `daemon.ts` `readOrderResult`, after the meta/catch-up/source-binding block, replace the body with:
```ts
const events = this.store.readOrderEvents(meta.file, orderId);
return projectOrderResult({
  threadId, orderId, meta: meta!, events, ...(authorized ? { authorized } : {}),
  children: () => this.localTaskChildren(threadId, orderId),
  replyAddress: (agentId) => this.registry.get(agentId)?.address,
  declineAddress: (agentId, at) => this.declinerAddress(agentId, at),
});
```
Keep the existing early returns unchanged.

- [ ] **Step 5: Run projection + contract suites**

Run: `PATH=... npx vitest run tests/order-result-projection.test.ts tests/observer-read.test.ts tests/result-closure.test.ts tests/task-list-projection.test.ts tests/architecture-boundaries.test.ts`
Expected: PASS. Then `npm run typecheck` PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/daemon/src/domain/order-result.ts packages/daemon/src/daemon.ts tests/order-result-projection.test.ts
git commit -m "refactor(daemon): extract exact Order result assembly"
```

---

### Task 2: Post-catch-up binding and timestamp-fallback integration tests

**Files:**
- Modify: `tests/observer-read.test.ts` (add cases after the existing mismatch block)
- Modify: `tests/result-closure.test.ts` if the historical-timestamp case belongs better there

**Interfaces:**
- Consumes: existing `startDaemon`, `CafeClient`, the same spy patterns already in these files.
- Produces: no new production symbols; locks the adapter branches.

- [ ] **Step 1: Add the two catch-up branches test**

In `tests/observer-read.test.ts`, mock `catchUpReports` (spy) so the first call resolves after replacing `taskOrderMeta` behavior:
  - arm A: `taskOrderMeta` returns a valid meta on the first call, then `undefined` on the second → `observerRead` still resolves and reads the pre-await journal (assert `readOrderEvents` called once for that order with the original file);
  - arm B: second call returns a meta whose `file` is a different temp file → rejects with the hidden error and `readOrderEvents` was never called for that order.
Restore all spies in `finally`.

- [ ] **Step 2: Add the metadata-timestamp fallback test**

Create a Thread whose historical Order has a final reply recorded **before** a duplicate `order.created` (append it via `store.appendEvent` so the result window stops at the later creation), with `meta.finalReplyAt` set on the row. Assert `orderResult` returns `replies: []` and `finalReplyAt` equal to the meta value, and that `taskStatus` matches `projectTaskStatus` using that value.

- [ ] **Step 3: Run to confirm RED then GREEN**

Run before wiring nothing new (they should pass against Task 1's adapter if the adapter is faithful): `PATH=... npx vitest run tests/observer-read.test.ts tests/result-closure.test.ts`. If any branch fails, fix only the adapter logic (no new domain behavior), rerun. Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add tests/observer-read.test.ts tests/result-closure.test.ts
git commit -m "test: pin exact result catch-up and timestamp fallback"
```

---

### Task 3: Merge the two history-marker scans

**Files:**
- Modify: `packages/daemon/src/store.ts` (add `readOrderResultMarkers`, delegate `readOrderClose` optionally — see step 3)
- Modify: `packages/daemon/src/daemon.ts:8428-8448` (`taskOrderMeta` uses the new method)
- Create: `tests/store-order-markers.test.ts`

**Interfaces:**
- Consumes: private `scanBackward(file, visit)`.
- Produces:
  ```ts
  export interface OrderResultMarkers {
    /** `order.reported` exists for this exact order id. */
    reported: boolean;
    /** `at` of the last appended final reply for this exact order id. */
    finalReplyAt: number | undefined;
  }
  readOrderResultMarkers(file: string, orderId: string): OrderResultMarkers
  ```
  Semantics: iterate newest→oldest, update whichever marker is still unset, stop once both are found; a missing file yields `{ reported: false, finalReplyAt: undefined }`.

- [ ] **Step 1: Write the parity test**

`tests/store-order-markers.test.ts`: build journals with `replied`, `reported`, `created`, non-final replies, operator finals (`order.overridden` with `final: true`), a malformed line, a no-LF tail. For each fixture, compute the oracle by running the two existing predicates separately:
```ts
const oracleReported = !!store.findLastEvent(file, (e) => e.orderId === id && e.event.type === "order.reported");
const oracleFinal = store.findLastEvent(file, (e) => e.orderId === id && orderReplyView(e.event)?.final === true)?.at;
```
and assert `readOrderResultMarkers` matches. Include: report newer than final, final newer than report, neither, and a final at `at: 0`.

- [ ] **Step 2: Run, expect failure**

Run: `PATH=... npx vitest run tests/store-order-markers.test.ts` → FAIL (method missing).

- [ ] **Step 3: Implement the merged scan and route `taskOrderMeta`**

Implement `readOrderResultMarkers` with one `scanBackward` that stops when both found. In `daemon.ts` `taskOrderMeta`, replace the two `findLastEvent` calls with one `readOrderResultMarkers(meta.file, orderId)` call; build `reportedOrderId`/`finalReplyAt` from it identically. Do not change `readOrderClose` or `closingEvent`.

- [ ] **Step 4: Deterministic-work assertion + fix any shared-fixture oracle drift**

Assert on a synthetic 2,000-line journal that the merged method performs one backward pass by counting `store.readEvents`-style access via a wrapped `findLastEvent` spy: expect zero `findLastEvent` calls after the change for a `taskOrderMeta` read that finds both markers, versus the baseline's two. Keep this an assertion on call counts, not wall-clock.

- [ ] **Step 5: Run focused suites**

Run: `PATH=... npx vitest run tests/store-order-markers.test.ts tests/store-journal-index.test.ts tests/observer-read.test.ts tests/result-closure.test.ts tests/followup-outcome-recovery.test.ts` → PASS; `npm run typecheck` PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/daemon/src/store.ts packages/daemon/src/daemon.ts tests/store-order-markers.test.ts
git commit -m "perf(store): read exact result markers in one backward pass"
```

---

### Task 4: Expose journal-index counters on health

**Files:**
- Modify: `packages/daemon/src/daemon.ts` (`metrics()` return object + declared type)
- Modify: `tests/metrics.test.ts` (one new assertion block)
- Modify: `docs/specs/2026-12-04-cafe-architecture-roadmap.md` (evidence note in Round 82 section — Task 6)

**Interfaces:**
- Consumes: `Store.journalIndexStats(): JournalIndexStats | undefined`.
- Produces: `metrics.journalIndex` — `{files, bytes, hits, misses, rebuilds, evictions, readLines, readBytes, readIoBytes} | null`. `null` when the index is disabled. Explicitly not fallback I/O or heap.

- [ ] **Step 1: Add the failing assertion** in `tests/metrics.test.ts`: after a turn, `h.metrics.journalIndex` is defined (or `null`), and `readLines`/`readBytes` are numbers ≥ 0. Also assert no `journalIndex` key claims to be heap.

- [ ] **Step 2: Run, expect RED**

Run: `PATH=... npx vitest run tests/metrics.test.ts` → FAIL (missing key).

- [ ] **Step 3: Implement** — add `journalIndex: this.store.journalIndexStats() ?? null` to `metrics()` and its return type; widen the test's `Metrics` interface.

- [ ] **Step 4: Run** `tests/metrics.test.ts` + `tests/store-journal-index.test.ts` → PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/daemon.ts tests/metrics.test.ts
git commit -m "feat(daemon): expose journal index counters on health"
```

---

### Task 5: High-fanout evidence and deletion audit

**Files:**
- Modify: `docs/specs/2026-12-04-cafe-architecture-roadmap.md` (Round 82 evidence)
- Modify: `tests/store-journal-index.test.ts` (remove one identical assertion — see below)
- No product change unless a replacement is proven

- [ ] **Step 1: Re-run fanout controls serially** (Node 22): `node scripts/perf-task-fanout-exact.ts && node scripts/perf-task-fanout.ts`. Record: unchanged negative control (`awaiting_report` vs `done`), median/max only, on the Round 82 branch. Do not add a product switch.

- [ ] **Step 2: Decide on the truncated candidate.** Only wire it if a same-suite parity exists for complete/truncated/historical/Root-merge/rebuild/write-cost. If not (expected), record the blocked reason and keep the current selector.

- [ ] **Step 3: Remove the duplicated assertion** in `tests/store-journal-index.test.ts:208-210`: delete line 210's `files` re-check after `findEventById` (line 209) — the outcome is fully determined by the append at 207 and the assertion at 208. Keep 208 and 209.

- [ ] **Step 4: Run** `tests/store-journal-index.test.ts` → PASS. Commit.

```bash
git add tests/store-journal-index.test.ts docs/specs/2026-12-04-cafe-architecture-roadmap.md
git commit -m "docs: record round 82 fanout evidence and trim one duplicate assertion"
```

---

### Task 6: Verification, integration, handoff

**Files:**
- Modify: `docs/handoff/handoff.md` (new Round 82 section at the top of §5), `docs/specs/2026-12-04-cafe-architecture-roadmap.md` (Round 82 result), `docs/superpowers/plans/2026-12-06-cafe-exact-query-round82.md` (execution record)

- [ ] **Step 1: Full gates on the branch** (Node 22): `npm run typecheck`; `npm test`; `npm run check --workspace @cafe/web`; `npm run build:web`; `npm run routing:eval`. Expected: typecheck clean; 285 files, ≥1,746 passed, 2 skipped; web clean; 67/67 rules.

- [ ] **Step 2: Offline package smoke.** `npm run test:release` in a fresh isolated dir (as done for the baseline); expect the same 19 `ok` checks including the read-only pi/omp probe.

- [ ] **Step 3: Independent implementation review** of the branch diff; fix verified findings; rerun affected tests.

- [ ] **Step 4: Merge locally.** From `main`, `git merge --no-ff round-82-exact-query`; rerun the full suite + typecheck on the merged tree.

- [ ] **Step 5: Push** `origin/main` (fast-forward) after the merged tree passes; verify `git ls-remote origin refs/heads/main` equals local HEAD.

- [ ] **Step 6: Update handoff/roadmap** with evidence and remaining gates (#319/#321/#323 open; C/D untouched; directory-auth CI still red, not modified). Commit the docs on `main`.

- [ ] **Step 7: Confirm the working tree is clean and the branch is preserved.**
## Execution record

- Task 1: projection tests written first (8 `it`s), RED on missing module, GREEN after implementing. Ruling: return type inferred from the implementation — a hand-written shape narrowed `source` to `"operator"` only and diverged from the protocol reply event. Focused suites 17 passed; typecheck clean. Commit `6e5022e`.
- Task 1: Ruling: the plan named separate `OrderResultCallbacks`/`OrderResultDeclineAddress` interfaces; they live directly in `OrderResultProjectionArgs` — one consumer, no reuse. Cost if wrong: a later consumer needs a small type extraction.
- Task 2: both catch-up branches and the metadata-timestamp fallback pinned. The catch-up test was mutation-checked (removing the post-catch-up file re-check made it fail); the fallback test was mutation-checked the same way (dropping `?? meta.finalReplyAt` made it fail). Ruling: the timestamp case is asserted through the HTTP result route because `order/result` intentionally omits `finalReplyAt`; fixtures must update the live in-memory meta, which the adapter prefers over the stored row. Commit `630b4b0`.
- Task 3: marker parity test written first (8 cases against the two-predicate oracle), RED on missing method, GREEN on one `scanBackward` pass. `taskOrderMeta` routes through it; `readOrderClose`/`closingEvent` untouched. Ruling: the deterministic-work assertion pins `taskOrderMeta` → one `readOrderResultMarkers` call and zero `findLastEvent` calls, because the merged method legitimately uses `scanBackward`. Commit `4c7765f`.
- Task 4: health metric test written first (RED on missing `journalIndex`), then `metrics.journalIndex = journalIndexStats() ?? null` with a normal `import type`. Commit `ae1fb8e`.
- Task 5: fanout controls rerun serially on Node 22.23.4 (synthetic fixtures, 9 warm samples): exact negative control unchanged (`awaiting_report` → `done` if tie-break changes); truncated baseline/sorted/incremental medians ~734/~229/~2.55 ms. No product wiring — complete/historical/Root-merge/rebuild/write-cost remain unproven. Ruling: kept the `store-journal-index.test.ts` assertion the plan intended to delete — line 208 runs before `findEventById`, line 210 after it, and only 210 proves that a lookup which cannot build an index leaves no empty entry. Commit `c2af1c5`.
- Task 6: branch gates clean (see handoff). Merge/push recorded in the handoff after the merge-tree rerun.
- Review (independent, whole-branch): no Critical; two Important, both test-only. Fixed: the historical-timestamp test's `taskStatus` assertion was vacuous (`undefined === undefined`) — added a linked child plus a projection case where a window final at `0` against metadata `100` flips `awaiting_report`/`done`; mutation-checked. Replaced an unawaited `waitFor` with a synchronous re-read assertion. Deferred minors: the `lastEvent` zero-call assertion couples to unrelated `knownOrders`/`readOrderClose` paths; a callback parameter named `at` holds a `ThreadMeta`; the metrics `null` branch is unreachable in production.
- Compatibility probe: a journal final line missing `at` yields the same `finalReplyAt: undefined` through the old predicate and the merged scan — no product change needed.
- Post-fix full suite: **287 files, 1,766 passed, 2 skipped**; typecheck clean. Commit `726e1d7`.
- Integration: merged into `main` with `--no-ff`; merged-tree typecheck clean and full suite 287 files, 1,766 passed, 2 skipped. Pushed `origin/main` (fast-forward `53a123c..c419ad8`), remote ref verified equal. Handoff commits after the push are local only, per the round's authorization. Local Root restarted after the merge; `cafe doctor` no failures (old Pi-entry warning remains), teamlab 4/4 online, 0 open; `metrics.journalIndex` visible.
