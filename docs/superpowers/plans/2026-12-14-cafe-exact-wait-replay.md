# Exact Order Wait Replay Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let CLI and MCP see an existing exact Order answer without waiting for closure, and give scoped correction for invalid Order IDs.

**Architecture:** Use the existing bounded Thread SSE transport. Opted-in waits can replay indexed prior answer evidence before the normal page, then join live traffic in publication order; HTTP handlers share a wrong-Order diagnostic without changing mutation or WS authorization.

**Tech Stack:** TypeScript, built-in SQLite, SSE, Vitest.

**Spec:** [`docs/superpowers/specs/2026-12-14-cafe-exact-wait-replay-design.md`](../specs/2026-12-14-cafe-exact-wait-replay-design.md), revised after independent review.

## Global Constraints

- Protocol 7 and schema 12; no new public knob, third-party dependency, release capability, or Connector behavior.
- Open/closed state is independent of whether a final answer arrived. Timeout and cancellation never switch Order IDs.
- Preserve existing report, auth, fail-closed TLS, replay IDs, and legacy non-opted streams.
- Use the existing index and a 32-answer / 128 KiB cap on extra encoded evidence; count truncation and unresolved evidence explicitly.

## Review Focus

- Foreign and invented Order IDs are indistinguishable in a readable Thread; missing/unauthenticated Threads do not expose a current Order (Task 1).
- An oversize or unresolved accepted reference must not appear as an empty final (Task 2).
- Resuming after a historical terminal must not rewind the cursor (Task 2).
- A live close or queue overflow during backpressure must not silently skip replay (Task 2).
- A stop while closing or after a newer turn starts must never cancel the later turn or falsely report no answer (Task 3).

---

### Task 1: Scoped exact HTTP errors

**Files:** `packages/daemon/src/server.ts`, `packages/cli/src/{errors,follow,mcp}.ts`, `packages/protocol/src/order-wait.ts`, `tests/{sse-after,mcp,caller-identity}.test.ts`.

**Interfaces:** Private HTTP `wrongOrderInThread(daemon, threadId, orderId)` returns `{ error: "order_not_in_thread", message, latestOrderId }` only for a known Thread and a nonmember Order. `orderWaitHttpError(res: Response, message: string)` in CLI errors returns a `CliError` with `status` and sanctioned scoped code. New SSE requests include `waitEvidence=1`.

- [ ] Red: assert opted-in wrong-ID SSE 400 includes exact current ID for invented/foreign IDs, non-opted and unknown Thread still 404, known old cancel remains stale, invalid cancel changes no event. Exercise the error through MCP/CLI.
- [ ] Implement one classifier for `/result`, opted-in `/stream` and the authorized cancel handler. Check exact membership without broad scanning. Preserve existing wrong-Order read wording and present an exact-read next step, not an alternate cancellation. Parse only recognized structured HTTP errors, keep old fallback status, and stop retrying this permanent classification.
- [ ] Green: `CAFE_TEST_RERUN=0 npm test -- --maxWorkers=2 tests/sse-after.test.ts tests/mcp.test.ts tests/caller-identity.test.ts`; commit Task 1 with visible diff.

### Task 2: Indexed replay and ordered handover

**Files:** `packages/daemon/src/{server,store,sse-writer}.ts`, `tests/{sse-after,sse-backpressure,query-plans,order-result-projection}.test.ts` as applicable.

**Interfaces:** `Store.readWaitAnswerPrefix(file: string, orderId: string, before: string, terminal?: string): { answers: string[]; partial: boolean }` returns capped encoded envelopes, with HTTP framing owned by the route. Use existing `readEventsAfter`, durable `closingEvent`, and `orderCloseView`. Acknowledged opt-in has `x-cafe-wait-evidence: 1`. Named `wait-evidence-partial` has no SSE id.

- [ ] Red: use real accepted finals in a collect-all case, push one beyond 200 rows, then open an opted-in stream before close. Assert it returns the same final ID/text once; an old stream does not. Assert pre-page close keeps its cursor absent, valid cursor skips the prefix, gap replays it, replace does not create a bogus cursor, and slow replay plus live close preserves order. Cap and unresolved-reference fixtures assert explicit partial; check the exact indexed query avoids progress scans.
- [ ] Implement append-ordered exact final position selection with no payload scan over progress, then individually bound/hydrate/frame one answer at a time. A regular cursor skips the prefix; snapshot fallback close and normal page before first yield. During opted-in replay buffer publication in one bounded FIFO, drain writer before each frame, and end for resume on overflow. Keep legacy path and caller authorization intact.
- [ ] Green: `CAFE_TEST_RERUN=0 npm test -- --maxWorkers=2 tests/sse-after.test.ts tests/sse-backpressure.test.ts tests/query-plans.test.ts tests/order-result-projection.test.ts`; repeat the same seven timing/replication files three times at four workers against the pre-change baseline.

### Task 3: CLI/MCP evidence on wait and stop

**Files:** `packages/protocol/src/order-wait.ts`, `packages/cli/src/{follow,mcp}.ts`, `tests/{cli-follow,cli-follow-timeout,mcp,mcp-report-wait,routing-grace}.test.ts`.

**Interfaces:** Follow `onEvidencePartial?(): void` on the named frame only. `FollowState` holds a pinned Order, consumed terminal and JSON replies for the exact Order. Both consumers suppress re-display of the same exact final event ID; distinct equal-text finals remain distinct.

- [ ] Red: test JSON stop with one accepted final and no close, stop before pinning, different latest Order on reconnect, stop after selected close, and partial evidence. MCP keeps open status and accurate text for actual final, interim-only, defer, and partial. Exercise CLI and MCP against the real collect-all replay fixture; preserve legacy closed historical results.
- [ ] Implement pinned request/scope/cancel in CLI, update presentation while consuming frames, and reuse already consumed data on stop without new reads. MCP uses acknowledged replay and existing closed `/result` fallback. Do not infer `done` or a canceled result from a final reply.
- [ ] Green: `CAFE_TEST_RERUN=0 npm test -- --maxWorkers=2 tests/cli-follow.test.ts tests/cli-follow-timeout.test.ts tests/mcp.test.ts tests/mcp-report-wait.test.ts tests/routing-grace.test.ts`. Review diff, then full suite, typechecks, Web, offline routing and release gates before integrating.
