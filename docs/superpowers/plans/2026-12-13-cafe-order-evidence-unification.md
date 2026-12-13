# Order evidence unification — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use `- [ ]`.

**Goal:** One interpretation layer for exact Order reads, work state, and linked-child outcomes, plus a bound on a member waiting at its terminal.

**Architecture:** A pure `@cafe/protocol/work-state` projection; additive error classification in `observer/read` and `order/result`; a live-only waiting check wired into the existing reducers' progress rule; additive `children` facts in the exact result. No wire request, schema, feature or settlement changes.

**Tech Stack:** TypeScript (Node 22 type stripping), vitest, npm workspaces.

**Spec:** `docs/superpowers/specs/2026-12-13-cafe-order-evidence-unification-design.md` (rev.4)

## Global Constraints

- Protocol 7, schema 12 unchanged. No new event type, feature advertisement, config key or deadline constant.
- Authorization of `observer/read` and `order/result` is unchanged; never widen it to produce a better error.
- Journal stays the record; `order.heartbeat` stays live-only; replay must fold the same events.
- Every new response field is additive and bounded.
- Teammate-facing text is plain; keep existing strings where behavior is identical.
- Verification gate before merge: typecheck, full suite, `routing:eval`, web check+build, `test:release`.

## Review Focus

- An authorized observer passing a Thread ID as `orderId` must get a corrective message, not the hidden one.
- A waiting member on a unicast Order must be bounded by the existing idle window, and a heartbeat must not extend it.
- A stale registry row on a closed Thread must never render as a live wait.
- A failed linked child must not be truncated out of the result by 50 completed children.
- An observer must not learn child IDs from channels it cannot read.

---

### Task 1: Work-state projection (E2 core)

**Files:**
- Create: `packages/protocol/src/work-state.ts`
- Modify: `packages/protocol/package.json` (export `./work-state`)
- Test: `tests/work-state.test.ts`

**Interfaces:**
- Produces: `WorkState`, `projectWorkState(agent, thread?): WorkState` as in the spec;

- [ ] Step 1: failing table test covering idle / working / bound waiting / unbound / stale busy / stale waiting / `activeOrders: []`.
- [ ] Step 2: run it; expect module-not-found.
- [ ] Step 3: implement the module (pure, protocol types only).
- [ ] Step 4: pass; add a bounds test asserting no `daemon`/`store`/node-builtin import.
- [ ] Step 5: commit.

### Task 2: Exact read error classification (E1)

**Files:**
- Modify: `packages/daemon/src/daemon.ts` (observer/read, order/result), `packages/daemon/src/server.ts` (result route), `packages/cli/src/groups/core.ts` (message only)
- Test: `tests/observer-read.test.ts` (new cases), `tests/exact-read-errors.test.ts`

- [ ] Step 1: failing tests: authorized observer `{threadId, orderId: threadId}` → `order_not_in_thread` naming latest ID; wrong existing ID from another Thread unreadable; unknown Thread hidden; HTTP 400 + `latestOrderId`; asker-only RPC retains `not_found`.
- [ ] Step 2: run; expect old generic message.
- [ ] Step 3: implement. Observer: auth first, then classify. RPC order/result: preserve existing access and not_found. HTTP: local token path returns 400 + latestOrderId.
- [ ] Step 4: pass; run `tests/observer-read.test.ts tests/exact-read-errors.test.ts`.
- [ ] Step 5: commit.

### Task 3: Waiting bound (E3)

**Files:**
- Modify: `packages/daemon/src/domain/order-core.ts` (`OrderContext.isWaitingForInput?`, heartbeat/ack progress), `packages/daemon/src/orders/shell.ts` (pass through), `packages/daemon/src/daemon.ts` (wire from registry; reason in deadline branch)
- Test: `tests/waiting-deadline.test.ts`

- [ ] Step 1: failing tests with a short `deadlineIdleMs`: bound waiting target heartbeats, reaches idle deadline, fails `waiting for input in its terminal`; unicast closes at its existing idle deadline; waiting on another Order unaffected; heartbeats still prevent `lost (missed heartbeats)`; replay folds the journaled failure identically.
- [ ] Step 2: run; expect no failure.
- [ ] Step 3: implement: a waiting target's heartbeat does not advance `lastProgressAt`; deadline branch uses the waiting reason for that target; wire `isWaitingForInput` from the current local Agent session and its exact active assignment. Replay context has no such hook.
- [ ] Step 4: pass; run `tests/waiting-deadline.test.ts tests/waiting-for-input.test.ts tests/routing-grace.test.ts tests/heartbeat.test.ts`.
- [ ] Step 5: commit.

### Task 4: Children facts (E4) and consumers

**Files:**
- Modify: `packages/daemon/src/domain/order-result.ts`, `packages/daemon/src/daemon.ts` (adapter passes `childAllowed` for observer), `packages/cli/src/groups/core.ts` + `follow.ts`, `packages/web/src/pages/Conversation.tsx` header
- Test: `tests/order-result-children.test.ts`, CLI case

- [ ] Step 1: failing tests: failed child first; 60 children capped with failing one present; observer omits unreadable-channel child and sets `childrenPartial`; CLI prints "linked task … did not answer".
- [ ] Step 2: run; expect missing field.
- [ ] Step 3: implement the field, ordering/cap, observer filter, CLI/Web display.
- [ ] Step 4: pass; run related suites.
- [ ] Step 5: commit.

### Task 5: Playbook and consumers of work state

**Files:**
- Modify: `packages/protocol/src/index.ts` (observer/front-door sentences), `packages/cli/src/groups/core.ts` (wait line via projection), `packages/daemon/src/router.ts` (availabilityLabel via projection), `packages/web/src/pages/Agents.tsx`/`Conversation.tsx` (via projection), `packages/daemon/src/services/observer-digest.ts` (projection for waiting filter)
- Test: extend `tests/observer-watch.test.ts`, `tests/routing-rules.test.ts`, `tests/waiting-for-input.test.ts`

- [ ] Step 1: failing tests for projection-backed display (stale closed Thread never `waiting`; unbound prompt keeps unavailable ordering).
- [ ] Step 2: run; expect failure.
- [ ] Step 3: implement switches; add the two playbook sentences.
- [ ] Step 4: pass; run the suites.
- [ ] Step 5: commit.

### Task 6: Agent-facing documentation

**Files:**
- Modify: `README.md`, `README_zh.md`, `docs/guides/agents.md`, `docs/guides/agents_zh.md`, `skills/cafe/SKILL.md`, `packages/protocol/src/version.ts` (mismatch hint → operations guide)

- [ ] Step 1: README entry points for agents: ask with the installed tool, keep Thread and Order IDs, verify by exact Order. Short, no duplication; guides hold the full contract.
- [ ] Step 2: fix skill's Ctrl-C/timeout text (exceptions while awaiting clarification or a delegated report) and the protocol mismatch hint (point to the operations guide section, not the README; do not instruct `@latest` blindly).
- [ ] Step 3: run the docs link test and `npm run check` for web if it parses examples.
- [ ] Step 4: commit.

### Task 7: Round close

- [ ] Full gate: typecheck, full suite, `routing:eval`, web check/build, `test:release`.
- [ ] Update `docs/handoff/handoff.md` (Round 125) with evidence, what remains for people.
- [ ] Merge to `main` locally, resolve conflicts, push.

## Implementation rulings

- The existing whole-Order deadline is terminal. Pausing renewal reuses it and preserves explicit/hard cutoffs and collection. No new fallback, timer or state is recorded.
- The observer's correction uses the readable Thread only. Foreign and unknown Order IDs are equivalent, and the asker-only RPC retains the original response.
- The child preview names the child's own Order, keeps attention items first and has no authority to determine approval. Web keeps using its existing child request.
