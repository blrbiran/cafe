# Cafe routing admission and explicit defer (Round 120)

Addresses #333 (routing accountability), #331 (model-output admission) and the explicit-defer
half of #304. #332's negation gate is a release-boundary question, not a routing question; this
spec only extracts the receipt predicate it depends on and records the gate, it does not lift it.

Baseline: `main` at the Round 119 handoff commit. Protocol 7, schema 12, `local-collection-v1`
not advertised.

## Problem

Four user-visible failures share one root: the delivery decision and the delivery receipt are
not the same fact, and each consumer invents its own.

1. **A retry hint can send a question to another team.** `channelFailure()` lists every reachable
   channel on the Host, sorted alphabetically, and writes `Retry with --channel <first>` into the
   daemon's `reason`. In the teamlab dogfood, `#peer-loop` (another team) sorted first and became
   the recommendation.
2. **Availability is not a routing input.** `eligible()` filters role/status/observer/channel/roster,
   and `RulesRouter` tie-breaks on `status === "idle"`. A member that is `busy` only because it is
   blocked at a terminal dialog is indistinguishable from a member doing work; a member already at
   its concurrency limit is indistinguishable from an idle one. `waitingFor` and `activeOrders` are
   already on `AgentRecord` and already travel with every `agent/status`.
3. **A model can privately split a comparison question.** The rules path refuses to split when a
   clause is not an independent task (`describesTask`). The model path (`exactVariants`) only checks
   that the two variants are verbatim halves of a mechanical split — so `compare billing, and search
   latency` can be split into two private halves. Both paths must share the same conservative guard.
4. **A run that has no result yet looks finished.** A member can end a turn with "I'll report when it
   finishes" and the Order closes `done` with no machine-readable sign that a result is still
   expected. The late-report channel exists and is authenticated (#208/#348), but the close-time
   state does not say "pending".

A fifth item is an observability gap rather than a routing defect: `routingStats()` cannot express
`rewriteRate`/`fallbackRate`/`skipRate`/`noOwnerRate`, so a routing change cannot be judged from
production data. It is included because it is cheap once decisions persist what they already carry.

## Non-goals

- No protocol bump, no schema change, no new event type. Every wire addition is an optional field
  on an existing object, gated by a feature or simply ignored by an older reader.
- No automatic deferral inferred from reply wording. A member must ask for it.
- No change to `collect: all`, to explicit addressing, to follow-up routing, or to the team front
  door.
- No lifting of the `local-collection-v1` hold, no #392 implementation, no #376 data repair.

## A1. Routing accountability (#333)

**A1.1 The daemon reports facts; the caller chooses the retry.**

`channelFailure()` keeps a neutral sentence ("Eligible recipients are available in #a, #b") and
adds `alternatives: string[]` to `RoutingDecision` (optional, additive). The daemon no longer names
a recommended channel: it does not know which team the asker belongs to, and `order.created.from`
does not carry one.

The CLI decides the recommendation locally. It already resolves the nearest roster for `cafe team`
commands; when that roster owns one of the alternatives and that channel is the retry target, the
CLI says so. Otherwise it prints the list and `--channel <name>` without picking. `--json` carries
`decision.alternatives` unchanged. Web and agent callers render the neutral sentence only.

**A1.2 Availability reorders ties, it never overrides ownership.**

`RulesRouter.score()` gains a third sort key after `(score, weak)`: `availabilityRank`, where a
candidate that is `waitingFor` a dialog, or whose `activeOrders.length >= concurrency`, ranks after
an equally-scored candidate that is neither. It is a tie-break only, like `historyPenalty`: a
strictly better description score still wins, and explicit addressing/follow-up/team front door are
untouched. `historyPenalty` keeps its position between the two so the existing decline test keeps
passing.

The LLM prompt gains one line per candidate (`available: yes|waiting|<n>/<concurrency> orders`) and
one policy sentence ("prefer an available candidate when two fit equally well"). Because the cache
key is the rendered prompt, any change to availability invalidates that decision by construction.

**A1.3 One split guard for both paths.**

`describeTaskClause(text)` (the existing `describesTask` regex, exported) becomes the shared guard.
`exactVariants()` returns undefined unless both clauses pass it. The rules path keeps using it to
decide fan-out; the model path uses it only to decide whether private parts may be sent (the shared
body is still delivered when it fails, with `whyNot` noting it).

**A1.4 Eval scores exactness, not inclusion.**

`router-eval` scoring for multicast changes from "expected ⊆ got" to "got set === expected set", and
a case may declare `variantText` to assert what each target receives. Fixtures gain: the comparison
question that must stay unicast, a two-clause question that must split with exact halves, a CJK
abbreviation pair (`库连不上了` → db; `发版流程卡住了` → infra) and a no-owner sample that must not
fan out to three. `--max-unstable` is wired to the existing exit-code gate in CI documentation only;
no paid model runs here.

**A1.5 No-owner is a first-class outcome for the rules path too.**

When the rules router has no positive match it currently fan-outs to top-k with confidence 0.3. It
keeps doing that for *plausible* questions, but a body with no token overlap at all (every score 0)
returns `noOwner` with a new failure code `no_owner`, so `cafe ask` says "no Barista owns this;
retry with --to or --broadcast" instead of silently asking three. Any positive `weak` overlap keeps
today's top-k. This is deliberately narrower than "abstain whenever unsure": the dogfood showed
that Chinese abbreviations are valid questions with no keyword hit, and dropping them would lose
real work. The narrower rule only fires when the question shares no token with any candidate.

## A2. Model-output admission (#331)

- `RoutingDecision.downgraded?: true` plus `downgradeReason?: "broadcast" | "fanout" | "variants"`
  when the daemon delivers less than the model asked for. `reason` keeps the human sentence; the
  struct is what `--json`, Web and `routing-stats` read. Set for a reduced broadcast, a TOP_K cut,
  and a rejected variant partition.
- `whyNot` is extended to name every dropped target with a stable reason (`outside the fan-out
  limit`, `the model listed it as a fallback`, `model-proposed part is not an independent task`).
  It is bounded (already `TOP_K * 2`); no new truncation.
- Malformed/abstain handling is unchanged (already implemented and tested, r127).

## A3. Receipt predicate (#332, no capability change)

`domain/settlement.ts` gains one exported predicate:

```ts
/** A target with no committed receipt (never acked, never heartbeated) is silent. */
export function silenceOnly(targets: ReadonlyMap<string, Target>, receipts: ReadonlySet<string>): boolean
```

`onTimer("grace")` uses it for both paths: with a committed `collectionPolicy` a target is skipped
only if it is silent; without one it keeps the legacy "skip every pending target" behaviour. This
makes the difference between the two shipments one named boolean instead of an inline condition.
The gate (`CURRENT_FEATURES` excludes `local-collection-v1`) is unchanged; the release matrix is
recorded in the spec's Acceptance section as still pending.

Included tests: the existing `routing-grace` suite plus one unit test that a legacy Order still
skips an acked target (proving the fence is not silently widened).

## A4. Explicit defer (#304, narrow)

**Wire.** `order.replied` gains `resultPending?: true` and an optional short `pendingReason`
(≤ 200 chars, control characters stripped). It is an optional field on an existing event: an older
reader ignores it, and an older daemon never accepts it because the extension only offers `defer`
when `/api/health.features` includes `explicit-defer-v1`.

**Behaviour.** `cafe_reply({ finalResult: true, resultPending: true, text })`:
- closes the Order as `done` exactly as today (settlement unchanged);
- records the marker; the Thread projection (`projectTaskStatus`) reports `awaiting_report` instead
  of `done` for that exact Order, and `cafe thread`/`cafe ask` say "no result yet — the report path
  is ..." instead of only `— done`;
- the existing authenticated late report (`reportThreadId`/`reportOrderId`) clears it, with no new
  authorization;
- an explicit defer is a *declaration by the producer*, never inferred from text.

**Guards.** The marker is accepted only from the delivered recipient of that exact Order before or
at close; it is idempotent per Order (a second marker with different text conflicts); cancelling the
Order clears it to `cancelled`; a resumed/restarted daemon reads it from the journal, not memory.

**Out of scope.** Automatic wake of the asker on a late report is already the report path; durable
"will produce a result later" scheduling is not added.

## Approaches considered

| Approach | Trade-off | Decision |
| --- | --- | --- |
| New `OrderReceipt` aggregate table + new event types for defer | cleanest model, needs schema + protocol bump and a migration gate, blocks this round on #332/#392 coordination | rejected |
| Optional fields on existing events + one shared predicate | no version bump, older readers ignore, fence stays where it is; the projection still has two code paths | **chosen** |
| CLI-side prompt engineering only (tell the model to be careful) | no structural guarantee, unverifiable in eval | rejected |

## Acceptance

1. **A1.1** `channelFailure` returns `alternatives` and no "Retry with" sentence; a teamlab caller
   in a roster gets that roster's channel recommended; a caller outside any roster gets a neutral
   list (`tests/channel-routing.test.ts`).
2. **A1.2** same name/description, one `waitingFor` and one idle → idle chosen; a strictly worse
   description still loses to a busy better match (`tests/routing-rules.test.ts`).
3. **A1.3** `compare billing, and search latency` delivered as one shared body (no variants) on both
   the rules and the scripted-model path (`tests/router-control.test.ts`).
4. **A1.4** `npm run routing:eval` exits 0 with exact-set scoring; `--max-unstable 0` documented in
   CI; no paid model in `npm test`.
5. **A1.5** zero-overlap body → `noOwner`/`no_owner` and no delivery; a body with any weak overlap
   keeps top-k (`tests/routing-rules.test.ts`).
6. **A2** reduced broadcast/fanout/variant sets `downgraded` + `whyNot`; `--json` exposes it;
   `routing-stats` counts it (`tests/router-control.test.ts`, `tests/routing-observability.test.ts`).
7. **A3** `silenceOnly` is the single grace predicate; a legacy Order still skips an acked target
   (fence not widened) (`tests/routing-grace.test.ts`).
8. **A4** defer closes `done` but the exact result says `awaiting_report`; a late report flips it to
   `done`; a second defer with different text conflicts; an old daemon (no feature) is never sent
   the field (`tests/order-report-lifecycle.test.ts`, `tests/pi-extension.test.ts`).
9. Regression: full `npm test -- --maxWorkers=2`, typecheck, web check/build, `routing:eval`.

## Release gates still open (unchanged)

- #332: installed old/new package refusal of a fenced Home, managed automatic fallback with and
  without a committed policy, mixed-version passive replication, owner pre-upgrade backup restore.
- #392: protocol/schema plan after schema 13 is taken by the #332 fence.
- #376: authorized closed-copy evidence.
