# Routing admission and explicit defer — implementation plan

Spec: `docs/superpowers/specs/2026-12-13-cafe-routing-admission-design.md`
Branch: `round-120-routing-admission`

Order matters: A1 first (no wire change), then A2 (additive decision fields), then A3 (predicate
extraction), then A4 (the one persisted semantic change). Each phase ends with its focused tests
green before the next starts.

## Phase A1 — routing accountability (#333)

### A1.1 Alternatives are facts, the retry is the caller's

1. `packages/protocol/src/index.ts` — `RoutingDecision`: add
   `alternatives: z.array(z.string()).optional()`. Additive, ignored by older readers.
2. `packages/daemon/src/orders/routing.ts` — `channelFailure()`: drop the `Retry with --channel`
   sentence from `reason`; keep `"No eligible recipients in #X. Eligible recipients are available
   in #a, #b."`; attach `alternatives` (bounded to 5, sorted for determinism).
3. `packages/daemon/src/daemon.ts` — `channelFailure()` passes `alternatives` through; no other
   change.
4. `packages/cli/src/groups/orders.ts` — on the `targets.length === 0` path, resolve the nearest
   team roster (`discoverTeamRoster(process.cwd())`) and, if exactly one alternative is that
   roster's channel, append `next: run cafe ask --channel <that channel>`; otherwise print the
   neutral list. `--json` gains nothing new (decision.alternatives already serializes).
5. Tests (`tests/channel-routing.test.ts`): reason has no `Retry with`; alternatives present and
   deterministic; a CLI case in a roster prints its own channel; a CLI case outside any roster
   prints no recommendation.

### A1.2 Availability reorders ties

6. `packages/daemon/src/router.ts` — compute `available(c)` = `!c.waitingFor && (c.activeOrders?.length ?? 0) < c.concurrency`;
   sort key becomes `(score desc, weak desc, available desc, tiebreak desc)`. `historyPenalty` stays
   inside `tiebreak`. Extract a pure `isAvailable(c)` so the LLM prompt and the rules path share it.
7. `modelPrompt()` — add `available: yes|waiting|N/M orders` to each candidate line; add one policy
   sentence. No other prompt change.
8. Tests (`tests/routing-rules.test.ts`): same name/description, `waitingFor` vs idle → idle; at
   concurrency limit vs idle → idle; strictly better score still wins over availability; existing
   history test unchanged (`tests/routing-eval.test.ts`).

### A1.3 One split guard

9. `packages/daemon/src/router.ts` — export `describeTaskClause`. `exactVariants()` returns
   undefined unless every variant's clause passes it. Add `whyNot` note only when the model
   proposed variants and they were rejected.
10. Tests (`tests/router-control.test.ts`): `compare billing, and search latency` with a scripted
    model proposing halves → no variants; a true two-task split still gets variants.

### A1.4 Eval scores exactness

11. `scripts/router-eval.ts` — multicast pass requires `got set === expect set`; optional
    `variantText` assert; `noOwner` case compares `d.noOwner`.
12. `tests/routing-fixtures.ts` — add: comparison must stay unicast; two-clause split with exact
    halves; `库连不上了` → db; `发版流程卡住了` → infra; `hello`/`what is the meaning of life` as
    no-owner samples (documented as the new default once A1.5 lands).
13. `tests/routing-eval.test.ts` — update the pass helper to exact-set and keep the existing
    `clear` assertions.

### A1.5 Zero-overlap is no-owner

14. `packages/daemon/src/router.ts` — in the fall-through branch: if every candidate's `score` is 0
    **and** every `weak` is 0, return `noOwnerDecision()` with `failure: "no_owner"`. Otherwise
    keep top-k.
15. `packages/protocol/src/index.ts` — `SubOrderFailure` += `"no_owner"`.
16. `packages/cli/src/groups/orders.ts` — the failure text for `no_owner` says "no Barista owns
    this; retry with --to or --broadcast".
17. Tests (`tests/routing-rules.test.ts`): zero-overlap → no targets, `noOwner`, `failure:
    no_owner`; any weak overlap → top-k unchanged; `库连不上了` is *not* zero-overlap (token
    bigrams overlap by construction? No — verify; if it is zero-overlap, the fixture expects
    no-owner, and the CJK case moves to "top-k with weak overlap" using a member whose tags share a
    bigram).

## Phase A2 — model-output admission (#331)

18. `RoutingDecision`: `downgraded?: true`, `downgradeReason?: "broadcast"|"fanout"|"variants"`.
19. `modelDecision()`: set them for reduced broadcast, TOP_K cut, rejected partition; keep `reason`.
20. `routing-stats.ts`: `rewritten` count (decisions with `downgraded`); `formatRoutingStats` line.
    Derive from the persisted `meta.reason`? No — decisions live on `order.routed`; add a
    `rewritten` counter from `meta` is not possible without a field. Instead count threads whose
    stored decision carried it: extend `ThreadMeta` with `routingDowngraded?: true` written where
    `meta.router` is written, then count it. (Cheapest correct source; no new table.)
21. Tests: `tests/router-control.test.ts` (fields), `tests/routing-observability.test.ts` (stats).

## Phase A3 — receipt predicate (#332)

22. `packages/daemon/src/domain/settlement.ts` — `silenceOnly(targets, receipts)`.
23. `order-core.ts` `onTimer("grace")`: with a policy, skip only silent targets; without, legacy.
24. Tests: existing `routing-grace` green; one new legacy case proving an acked target is still
    skipped (fence not widened).

## Phase A4 — explicit defer (#304)

25. `packages/protocol/src/index.ts` — `order.replied`: `resultPending?: true`, `pendingReason?: string`.
26. `version.ts` — `FEATURES` += `explicit-defer-v1`; `CURRENT_FEATURES` includes it (no schema or
    protocol change; the field is additive and ignored by old readers). CLI/extension gate on
    `/api/health.features`.
27. `event-columns.ts` — add `result_pending` column? Only if a read needs it efficiently. The exact
    result is read from `readOrderEvents`; a JSON scan is fine (one row per Order). No column, no
    migration.
28. `projectTaskStatus()` — a final reply with `resultPending` makes the exact Order
    `awaiting_report` (unless a report exists); a report flips it to `done`.
29. pi extension `cafe_reply` — accept `resultPending`/`pendingReason`, pass through the reply.
30. CLI (`follow.ts`) — the `— done` exit line says "no result yet; report path …" when the exact
    result carries `resultPending` and no report.
31. Tests: `tests/order-report-lifecycle.test.ts` (new), `tests/pi-extension.test.ts` (param),
    `tests/order-wait-contract.test.ts` (awaits report).

## Verification

- `npm run routing:eval` (offline) exits 0.
- Focused: `npx vitest run tests/routing-rules.test.ts tests/router-control.test.ts
  tests/channel-routing.test.ts tests/routing-grace.test.ts tests/order-report-lifecycle.test.ts`.
- `npm run typecheck`, `npm run check --workspace @cafe/web`, `npm run build:web`.
- Full `npm test -- --maxWorkers=2` once before commit.
- Web: no UI change in this round.

## Commits

1. `fix(routing): report channel alternatives without choosing for the caller (#333)`
2. `fix(routing): prefer an available candidate among equals (#333)`
3. `fix(routing): share the split guard and score the eval exactly (#333)`
4. `fix(routing): make no-owner a first-class rules outcome (#333)`
5. `fix(router): expose model downgrades as structured fields (#331)`
6. `refactor(collection): one silence predicate for grace (#332)`
7. `feat(orders): explicit result-pending marker with the late report path (#304)`
