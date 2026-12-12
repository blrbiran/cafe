# Rules routing precision — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or
> superpowers:executing-plans.

**Goal** Stop the narration-comma multicast, keep the routing source in an abstention, demote busy
and waiting candidates on ties, name duty holders, and record four routing rates. Spec:
[Rules routing precision](../specs/2026-12-12-cafe-rules-routing-precision-design.md).

## Task 1 — separability and abstention source

- `packages/daemon/src/router.ts` `decide`: replace the bare-comma `separable` regex with an
  explicit conjunction set; keep `splitClauses` as another sufficient witness. Add a unit test for
  the narration-comma case (unicast billing) and keep bare-`and` multicast.
- `packages/daemon/src/orders/routing.ts` `noOwnerDecision`: take `{ router, llmError?, reason?,
  confidence? }`, default to the current LLM shape at the call site.
- `packages/daemon/src/router.ts` `modelDecision`: pass `router: "llm"`; if rules ever abstain,
  pass `router: "rules"`.
- Tests in `tests/routing-rules.test.ts` and `tests/router-control.test.ts`.

## Task 2 — load tiebreak and prompt facts

- `RulesRouter.decide`: add `waitingFor` −10, full `activeOrders` −5, busy −0.5 to `tiebreak`;
  `activeOrders` undefined means unknown.
- LLM prompt: add three optional state lines per candidate (waiting yes/no, active count,
  concurrency) without titles.
- Tests: equal description picks idle; higher score still wins; missing `activeOrders` behaves.

## Task 3 — duty holders in the diagnostic

- `teams/resolution.ts` `resolveDuty`: return `holders?: { team, channel, addresses }[]` alongside
  the failure.
- `daemon.ts` explicit path: render holders for `ambiguous_duty` and `ambiguous_channel`; when the
  rosters share a channel, advise explicit member addresses; otherwise advise `--channel`.
- Tests in `tests/team-sessions.test.ts`.

## Task 4 — rates and attribution

- `protocol`: `RoutingDecision.repaired?: true`; `ThreadMeta.noOwner|llmError|repaired?: boolean`.
- `router.ts` `modelDecision`: set `repaired` when notes reflect a change.
- `domain/thread-state.ts`: write the three booleans from the committed decision on creation and
  `order.routed`; clear on a new turn.
- `routing-stats.ts`: four rates as `{ value, sampled }`; `formatRoutingStats` unchanged except an
  optional suffix; `/api/routing/stats` passes them through; `cafe stats` renders them.
- Fix `whyNot` attribution for tiebreak-only losses.
- Tests: `tests/routing-stats.test.ts`, `tests/routing-observability.test.ts`.

## Task 5 — fixtures and eval reporting

- `tests/routing-fixtures.ts`: the new cases from the spec, marked clear or recorded.
- `tests/routing-eval.test.ts`: assert the narration-comma case; assert explicit broadcast cases.
- `scripts/router-eval.ts`: print clear-set and hard-sample accuracy separately; keep the paid
  model path manual.
- Run `npm run routing:eval`, `npm test -- --maxWorkers=2 tests/routing-*.test.ts`.

## Global constraints

- No rules abstention; the ledger's criterion 6 stays a documented no-go.
- No change to explicit/follow-up/escalation/broadcast/front-door behavior.
- Full suite once before merge.
