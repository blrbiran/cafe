# Round 80 Architecture Slices Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the first safe slices of the #319 v2 master plan: a bounded journal index that removes history-linear assignment work, a bounded shared SSE writer, and test-fixture consolidation, without changing JSONL authority or protocol behavior.

**Architecture:** Add a derived, disposable, bounded in-memory journal index keyed by file stat signature; Store falls back to the existing scans whenever the index is unavailable. Add one SSE writer used by both daemon streams, with a bounded queue and an explicit `slow_consumer` gap on overflow. Consolidate only duplicated test runners, keeping every assertion.

**Tech Stack:** TypeScript (Node ≥ 22.19, type stripping), `node:sqlite`, `node:fs`, vitest, React web UI (not touched this round).

**Spec:** `docs/superpowers/specs/2026-12-06-cafe-architecture-master-plan-design.md`

## Global Constraints

- JSONL remains the current event authority; do not change persistence format, protocol, authorization, close selection, TLS trust, or startup order.
- The journal index is a derived cache: never persisted, never the final evidence for authorization; on any doubt fall back to the original scan.
- Bounded memory: per-file cap 8 MiB, total indexed bytes 32 MiB, 128 entries, LRU.
- SSE overflow must be explicit (`event: gap`, reason `slow_consumer`), not silent loss.
- Delete tests only with a replacement assertion; never delete an independent failure boundary.
- Commit after each slice.
- Do not push until the end-of-round integration step; the user authorized one push this round.

## Review Focus

- A journal rewritten in place with the same size but a different inode: the signature includes dev/ino, so the index must rebuild.
- A valid final JSON line without a trailing LF: it must remain readable through the index, and a later append that adds the separator must not duplicate or drop it.
- Two events carrying the same assignmentId with different bodies: lookup must still throw the ambiguity/conflict error.
- A slow SSE consumer whose `res.write()` returns false: queued bytes must stop growing at the cap, and overflow must end the stream with a gap.
- An external append between the index build and the next read: the stat signature must change and force a rebuild.

---

### Task 1: Bounded journal index module

**Files:**
- Create: `packages/daemon/src/journal-index.ts`
- Test: `tests/journal-index.test.ts`

**Interfaces:**
- Consumes: `ThreadEnvelope`, `OrderAssignment`, `OrderAssignmentReference` from `@cafe/protocol`.
- Produces:
  - `export interface JournalIndexOptions { maxFileBytes?: number; maxTotalBytes?: number; maxEntries?: number; maxLinesPerFile?: number }`
  - `export interface JournalIndexStats { files: number; bytes: number; hits: number; misses: number; rebuilds: number; evictions: number; readLines: number; readBytes: number }`
  - `export interface JournalIndexEntry { signature: string; bytes: number; offsets: number[]; byOrder: Map<string, number[]>; byAssignment: Map<string, number[]>; replacementOf: Map<string, number[]> }`
  - `export class JournalIndex { constructor(opts?: JournalIndexOptions); get(file: string): JournalIndexEntry | undefined; noteAppend(file: string, offset: number, env: ThreadEnvelope, preSignature: string | undefined, preSize: number, expectedSize: number): void; noteRead(lines: number, bytes: number): void; invalidate(file: string): void; invalidateAll(): void; stats(): JournalIndexStats }`

**Design details:**
- `signatureOf(file)` uses `statSync` and returns `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`, or `undefined` when the file is missing.
- `build(file)` reads the whole file only when `size <= maxFileBytes` (default 8 MiB); records every line start offset; parses each line; skips unparseable lines but still records their offset. For each envelope:
  - `byOrder.get(env.orderId).push(offset)`
  - for `order.assigned`: `byAssignment.get(event.assignment.assignmentId).push(offset)`
  - for `order.replaced` when `event.order.orderId === env.orderId && event.order.threadId === env.threadId`: push each `event.assignments[].assignmentId`
  - for `order.replaced` when `event.previousOrderId` is set: `replacementOf.get(event.previousOrderId).push(offset)`
- `get(file)` returns the cached entry only when its signature still matches; otherwise rebuilds. It touches LRU order and evicts oldest entries while `bytes > maxTotalBytes` or `files > maxEntries`.
- `noteAppend` extends an entry only when the entry exists, the pre-append signature matches, the entry's byte count equals `preSize`, and the current stat size equals `expectedSize`; otherwise it invalidates. It appends the offset and updates maps using the same rules as `build`.
- `appendEvent` derives the pre-append signature from the open fd's `fstat` (no `peek`/extra stat); an uncached file simply does not extend the index.
- `readEnvelopesAt` verifies each offset is a line start and each line parses; callers fall back to the scan on any mismatch. `noteRead` records the lines/bytes actually read.
- Stats counters: `hits` on a valid cached `get`, `misses` on absent, `rebuilds` on build, `evictions` on LRU removal.

- [ ] **Step 1: Write the failing tests**

Create `tests/journal-index.test.ts`. Cover:
1. `builds offsets and indexes assignments` — a temp file with `order.created`, `order.assigned`, an unrelated event, and an `order.replaced`; assert `byOrder`, `byAssignment`, `replacementOf` offsets point at the right lines.
2. `rebuilds when the stat signature changes` — build, append a line with `appendFileSync`, call `get`; assert `stats().rebuilds === 2` and the new event is indexed.
3. `rebuilds when the inode changes` — write a new file at the same path via `renameSync`; assert rebuild.
4. `keeps a valid final line without LF` — write `JSON.stringify(env)` with no trailing newline; assert the envelope is indexed.
5. `skips malformed lines but keeps following lines` — write a malformed line plus a valid one; assert the valid one is indexed.
6. `evicts by total bytes and entry count` — construct `new JournalIndex({ maxTotalBytes: 1, maxEntries: 1 })`; two imports; assert `stats().files <= 1` and `evictions >= 1`.
7. `noteAppend extends only with a matching pre-signature` — build, capture the signature, append through a direct `appendFileSync`, call `noteAppend` with the old signature; assert the index does not claim the new line, or invalidates.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/journal-index.test.ts`
Expected: FAIL because `journal-index.ts` does not exist.

- [ ] **Step 3: Implement `JournalIndex`**

Implement in `packages/daemon/src/journal-index.ts` per the design details. Use `readFileSync` for the bounded single-file build; compute offsets by scanning the buffer for `0x0a`. Do not keep parsed envelopes in the entry.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run tests/journal-index.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/journal-index.ts tests/journal-index.test.ts
git commit -m "perf(store): add a bounded journal index"
```

---

### Task 2: Store integration and equivalence tests

**Files:**
- Modify: `packages/daemon/src/store.ts` (class fields, `getOrderAssignment`, `readOrderEvents`, `appendEvent`, `close`)
- Test: `tests/store-journal-index.test.ts`

**Interfaces:**
- Consumes: `JournalIndex`, `JournalIndexStats` from Task 1.
- Produces: `Store.journalIndexStats(): JournalIndexStats`; optional constructor second argument `{ journalIndex?: JournalIndexOptions | false }`.

**Design details:**
- Add `private readonly journalIndex: JournalIndex | undefined` and initialize it only when not disabled. `false` disables the index for equivalence tests.
- Add `private readEnvelopesAt(file: string, offsets: number[]): ThreadEnvelope[]` that opens the file once, reads only those byte ranges (bounded by the next offset or EOF), and parses complete lines. Skip unparseable lines.
- `getOrderAssignment(file, orderId, assignmentId)`:
  - If the index is available and `entry = journalIndex.get(file)` exists, read only `entry.byAssignment.get(assignmentId) ?? []`, filter by `env.orderId === orderId`, and apply the exact same candidate/ambiguity logic as today.
  - Otherwise use the existing `readEvents` loop.
- `readOrderEvents(file, orderId)`:
  - If the index is available and `entry` exists, combine `entry.byOrder.get(orderId)` and `entry.replacementOf.get(orderId)`, dedupe and sort ascending, then find the **newest/last** offset whose event is a creation for `orderId` (`order.created` with `order.orderId === orderId`, or `order.replaced` with `order.order.orderId === orderId`). Return `[]` when there is no creation. Return the envelopes at offsets `>= creationOffset`, preserving file order. This matches the backward scan, which stops at the newest creation it meets.
  - Otherwise use the existing backward scan (keep it as a private fallback method).
- `appendEvent`:
  - Capture `preSignature = journalIndex?.get(file)?.signature` before writing (this also builds the index if it was absent).
  - After writing, compute `offset = size + Buffer.byteLength(separator)` and call `journalIndex?.noteAppend(file, offset, env, preSignature)`.
  - Keep the existing conflict check; it now benefits from the index through `getOrderAssignment`.
- `close()` calls `journalIndex?.invalidateAll()` (add the method in Task 1 if needed) or simply drops it.

- [ ] **Step 1: Write the failing equivalence tests**

Create `tests/store-journal-index.test.ts`:
1. `getOrderAssignment matches the scan fallback` — build a 200-event thread with an assignment near the start; create two Stores (one index enabled, one `journalIndex: false`); assert identical results for a hit and a miss.
2. `readOrderEvents matches the scan fallback` — build a thread with creation, assignment, replies, a follow-up creation, and a replacement; assert both Stores return the same event IDs for each order.
3. `append conflict detection still throws` — append an `order.assigned`, then append the same assignmentId with a different body; assert the second append throws.
4. `external append is visible` — append through `appendFileSync`, then `readOrderEvents`/`getOrderAssignment` sees the new event.
5. `index stats show reuse` — call `getOrderAssignment` twice; assert `stats().hits >= 1` and `stats().rebuilds === 1`.
6. `torn tail and malformed lines do not break lookups` — write a malformed line and a valid line without LF; assert lookups still work.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/store-journal-index.test.ts`
Expected: FAIL because the Store option and stats do not exist.

- [ ] **Step 3: Implement the Store integration**

Follow the design details. Keep the old scan as the fallback; do not delete it this round.

- [ ] **Step 4: Run focused tests and the existing Store suite**

Run: `npx vitest run tests/store-journal-index.test.ts tests/store.test.ts tests/assignment-receipt-recovery.test.ts tests/intake-recovery.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/store.ts tests/store-journal-index.test.ts
git commit -m "perf(store): use the bounded journal index for assignments and order reads"
```

---

### Task 3: Shared bounded SSE writer

**Files:**
- Create: `packages/daemon/src/sse-writer.ts`
- Test: `tests/sse-writer.test.ts`

**Interfaces:**
- Produces:
  - `export interface SseWriterOptions { maxQueuedBytes?: number; maxQueuedFrames?: number; endTimeoutMs?: number }`
  - `export interface SseWriter { writeFrame(frame: string): boolean; writeEvent(env: ThreadEnvelope, opts?: { id?: boolean; event?: string }): boolean; writeComment(text: string): void; endAfterDrain(): void; drain(): Promise<void>; close(): void; queuedBytes(): number; queuedFrames(): number; overflowed(): boolean }`
  - `export function createSseWriter(res: ServerResponse, opts?: SseWriterOptions): SseWriter`

**Design details:**
- `writeFrame` serializes a complete `data: ...\n\n` or `event: ...\ndata: ...\n\n` frame; returns `false` when closed or overflowed.
- If not blocked, call `res.write(chunk)`. If it returns `false`, set `blocked = true` and wait for `drain`; the chunk is already accepted by Node, so do not enqueue it.
- While blocked, enqueue later chunks until `maxQueuedBytes` (default 256 KiB) or `maxQueuedFrames` (default 1,000). On overflow: set `overflowed`, clear the queue, and emit one final `event: gap\ndata: {"reason":"slow_consumer"}\n\n` if `res.write` can accept it; then call `res.end()`. Never grow past the cap.
- `endAfterDrain()` marks the response for ending once accepted frames flush; a `endTimeoutMs` timer (default 5 s) forces the end if a socket never drains.
- `drain()` resolves when the response can accept another frame (or the writer is unusable); replay awaits it before each frame so a large healthy page is never treated as a slow consumer.
- On `drain`, set `blocked = false`, flush the queue in order, and stop at the first `false`.
- `close()` marks closed, clears the queue, and removes the `drain` listener.
- Use `Buffer.byteLength` for accounting.

- [ ] **Step 1: Write the failing tests**

Create `tests/sse-writer.test.ts` with a fake `ServerResponse` extending `EventEmitter`:
1. `writes directly while the response accepts data` — `write` returns true; assert frames pass through.
2. `stops at the first false and flushes on drain` — `write` returns false once; write three frames; assert only the first reached the fake; emit `drain`; assert the rest flush in order.
3. `bounds the queue by bytes` — set `maxQueuedBytes: 10`; block; write oversized frames; assert `overflowed()`, a `slow_consumer` gap was written, and `res.end` was called.
4. `bounds the queue by frames` — set `maxQueuedFrames: 2`; same shape.
5. `close stops writes and removes the listener` — assert no writes after close.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/sse-writer.test.ts`
Expected: FAIL because `sse-writer.ts` does not exist.

- [ ] **Step 3: Implement `createSseWriter`**

Follow the design details. Keep the writer independent of daemon state.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run tests/sse-writer.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/sse-writer.ts tests/sse-writer.test.ts
git commit -m "feat(sse): add a bounded shared writer"
```

---

### Task 4: Wire both SSE streams to the writer

**Files:**
- Modify: `packages/daemon/src/server.ts` (`stream()` and `eventStream()`)
- Test: `tests/sse-backpressure.test.ts`

**Design details:**
- Replace both handlers' direct `res.write` calls with one `createSseWriter(res)` per connection; keep the existing `finished`/`done` cleanup and the `streamCounts.sse` accounting.
- `stream()`: the writer's `writeEvent` replaces `res.write(...)`; the close detection still calls `done()` and `res.end()`. The ping interval calls `writer.writeComment("ping")`.
- `eventStream()`: same replacement; the initial `: connected` comment goes through the writer.
- On writer overflow, call `done()` (which unsubscribes) and leave `res.end()` to the writer. Do not throw.
- Keep the replay order unchanged: replay, then live subscription, then the optional closing event.

- [ ] **Step 1: Write the failing integration test**

Create `tests/sse-backpressure.test.ts`:
1. Start a daemon with `startDaemon`; open `GET /api/events` with a raw `http.request` whose response is paused (do not read).
2. Publish enough events (or use a small writer cap through an env var) to fill the queue; assert the connection ends and the received tail contains a `slow_consumer` gap or the response closes.
3. A normal reader still receives events.
   To keep the test deterministic, allow the writer caps to be injected through `CAFE_SSE_MAX_QUEUE_BYTES` / `CAFE_SSE_MAX_QUEUE_FRAMES` in `server.ts` (tests set them before starting the daemon). Default values remain the production caps.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/sse-backpressure.test.ts`
Expected: FAIL because the writer is not wired (the connection stays open or no gap appears).

- [ ] **Step 3: Wire `stream()` and `eventStream()`**

Follow the design details. Remove the duplicated direct-write logic; do not change authorization, filters, replay, or close semantics.

- [ ] **Step 4: Run focused tests**

Run: `npx vitest run tests/sse-backpressure.test.ts tests/events.test.ts tests/cli-follow.test.ts tests/cli-follow-timeout.test.ts tests/sse-slow-reader-baseline.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/server.ts tests/sse-backpressure.test.ts
git commit -m "fix(sse): bound per-connection writes and surface slow consumers"
```

---

### Task 5: Consolidate the duplicated test CLI runner

**Files:**
- Create: `tests/cli-runner.ts`
- Replace the three local CLI wrappers in `tests/attachments.test.ts:15`, `tests/codex-tui.test.ts:264`, `tests/connector.test.ts:215`. `tests/daemon-writer-lease.test.ts` keeps its general process launcher because it starts a daemon, not the CLI.
- Test: the four modified files.

**Interfaces:**
- Produces: `export function runCafe(args: string[], opts?: { home?: string; env?: Record<string, string>; input?: string; timeoutMs?: number }): Promise<{ status: number | null; stdout: string; stderr: string }>`
- Uses `process.execPath` and the repo's `packages/cli/src/main.ts`.

- [ ] **Step 1: Read the four local wrappers and record their differences**

Note which use `CAFE_HOME`, which inject `CAFE_*` env, and which pass stdin. The shared helper must cover all four without changing assertions.

- [ ] **Step 2: Implement `tests/cli-runner.ts`**

The helper sets `CAFE_HOME` when `home` is provided, merges `env`, writes `input` to stdin when given, and defaults `timeoutMs` to 30,000.

- [ ] **Step 3: Replace the four local wrappers**

Keep each call site's arguments and assertions; only the wrapper definition changes. Preserve any extra env each wrapper injected.

- [ ] **Step 4: Run the four suites**

Run: `npx vitest run tests/attachments.test.ts tests/codex-tui.test.ts tests/connector.test.ts tests/daemon-writer-lease.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add tests/cli-runner.ts tests/attachments.test.ts tests/codex-tui.test.ts tests/connector.test.ts tests/daemon-writer-lease.test.ts
git commit -m "test: share the CLI runner"
```

---

### Task 6: Classify unused exports and de-export only internal types

**Files:**
- Modify: files under `packages/*/src` with exports unused outside their own file, excluding package entry modules (`packages/protocol/src/index.ts`, `packages/protocol/src/client.ts`, `packages/protocol/src/peer.ts`, `packages/protocol/src/sse.ts`, `packages/protocol/src/cafeFile.ts`, `packages/protocol/src/urls.ts`, `packages/protocol/src/version.ts`) and everything under `packages/*/src/index.ts`.
- Test: `npm run typecheck` plus the full suite.

**Design details:**
- Generate the candidate list with a word-boundary reference scan over `packages`, `tests`, `scripts`, and `claude-plugin`.
- For each candidate, classify: (a) public package API — leave; (b) internal cross-file type used only in its own file — drop `export`; (c) genuinely dead — delete only when no runtime/test reference and no string-based dynamic use.
- Do not remove exports from `packages/protocol/src/index.ts` or package `exports` maps. Do not change protocol types.
- Keep this slice mechanical and small; it is not the main code-reduction program.

- [ ] **Step 1: Produce the classification list** and record it in the commit message body.
- [ ] **Step 2: Apply de-exports** one module at a time.
- [ ] **Step 3: Run `npm run typecheck`** and the tests for each touched package.
- [ ] **Step 4: Commit** the safe subset.

---

### Task 7: Full verification and integration

**Files:**
- Modify: `docs/specs/2026-12-04-cafe-architecture-roadmap.md` (Round 80 result)
- Modify: `docs/handoff/handoff.md` (round entry and next steps)

- [ ] **Step 1: Run the full default suite**

Run: `npm test`
Expected: all tests pass, with only the known default skips.

- [ ] **Step 2: Run typechecks and the web build**

Run: `npm run typecheck && npm run build:web && npm run routing:eval`
Expected: PASS.

- [ ] **Step 3: Run the performance readback**

Run: `node scripts/perf-query-recovery.ts`
Record the assignment hit/miss medians before and after, and state the workload; do not claim p99 or a system-wide speedup.

- [ ] **Step 4: Merge the branch into local `main`**

```bash
git checkout main
git merge --no-ff round-80-architecture-master-plan -m "Merge Round 80 architecture slices"
```

- [ ] **Step 5: Re-run the full suite on the merged tree**, then push `main` (authorized for this round only).

- [ ] **Step 6: Update the roadmap and handoff**, then give the chat-only executive summary.
