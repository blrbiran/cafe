# Rules routing precision and observability (#333)

Status: revised after independent review (Round 119). Baseline protocol 7, schema 12, `main` at
Round 118. This slice changes only decisions that no existing product contract depends on, and
records the one ledger criterion it deliberately does not meet.

## Decisions

### 1. A bare comma is not a second task

`RulesRouter` treats any comma as evidence of separability (`router.ts:115`) whenever two candidates
score ≥ 3. The ledger's example is one task with a trailing cause:

`the invoice total is wrong because of the proration, it started after the pricing change` →
multicast `[web, billing]`.

New rule: `separable` requires an explicit conjunction — `and`, `also`, `plus`, `as well as`,
`并且`, `同时`, `还有`, `；`, `;` — or a verbatim two-clause split from `splitClauses` (which
already requires `, and`, `and also`, `；`, `还是`…). A bare `,` alone no longer qualifies.

What this keeps: a genuine two-owner question ("refund page … **and** the invoice total …") still
multicasts, and the `as well as` shared-body case still multicasts. What this changes: the
narration-comma case becomes unicast to the stronger owner. Both directions are recorded in the
fixtures.

### 2. No abstention from the rules router

The review rejected the "zero score → `noOwner`" rule: `库连不上了` and `发版流程卡住了` are valid
requests that the bigram tokenizer does not match, and so are any roster whose wording the tokenizer
does not know. Abstaining on a zero keyword score would make the rules fallback (and therefore every
model timeout, malformed model output and Root-unreachable path) reject real work.

So the bounded top-k fallback for zero matches stays. The ledger's criterion 6 is recorded as
**deliberately not met in this slice**: without an intent signal that survives unknown vocabulary,
an automatic "nobody owns this" is unsafe. The safe path is a model abstention (already implemented,
#331) or an explicit `--broadcast`/`to:`. The issue recommendation will say so, rather than leaving
the criterion silently open.

### 3. Preserve the routing source in an abstention

`noOwnerDecision()` hardcodes `router: "llm"` (`orders/routing.ts:27`). When rules abstain, or when
a model fails and the rules fallback abstains, the decision is attributed to the LLM and both the
`llmError` and the fallback evidence are lost. Change it to take the concrete decision's source:

```
noOwnerDecision(source: { router; llmError?; confidence?; reason? })
```

which clears `targets`, `candidates` and `variants` (keeping #331's zero-delivery guard) and keeps
`router`, `llmError` and the reason. The LLM abstention passes `router: "llm"`; any rules abstention
passes `router: "rules"`. Callers look up the concrete router rather than assuming.

### 4. Load and waiting as a tiebreak

`RulesRouter.decide` receives full `AgentRecord`s, which already carry `waitingFor`, `activeOrders`
and `concurrency`. Add a load term to the existing tiebreak (after description score and weak
overlap, never beating a better description match):

- `waitingFor` present: `-10` (blocked on a person).
- `activeOrders.length >= concurrency`: `-5` (queue full).
- `status === "busy"` with neither: `-0.5` (working).

Missing `activeOrders` is "unknown", not "empty": only apply the queue term when the array exists.
`waitingFor.title` never enters a prompt, an event or a log line. The history penalty keeps its
current bounded range so it cannot cancel these terms.

Add the same three facts to the LLM prompt (three short optional lines per candidate), states only,
and accept that a state change produces a new cache entry — the prompt is already the cache key.

### 5. Duty diagnostics name actual holders

`resolveDuty` returns `ambiguous_duty` for two rosters in one channel and `ambiguous_channel` for
holders across channels; the daemon renders only `duty <name>: <code>` or a registry-wide scan.
Make the failure carry the holders it found (`{ team, channel, addresses }`), and render them for
both codes. When the rosters share a channel, `--channel` cannot disambiguate, so the advice names
explicit member addresses; otherwise it names the channel. `failure` codes do not change, and no
cross-channel delivery is added.

### 6. Routing observability

Add four optional rates to `routingStats()` and `/api/routing/stats`, with explicit denominators
over the same window of Threads the endpoint already reads (default 200, newest first):

- `noOwnerRate`: threads whose latest decision has `noOwner`.
- `fallbackRate`: threads whose latest decision carries `llmError` (the model failed and a fallback
  decided) — denominator is all window threads, so it is a rate per question, not per model call.
- `rewriteRate`: threads whose latest decision sets `repaired` (post-processing changed the model's
  output: broadcast reduced, fan-out capped, proposed variants rejected).
- `skipRate`: threads whose current turn has at least one `skipped` target state. It is per-turn by
  definition; the docs say so.

Each is `{ value, sampled }` where `sampled` counts threads whose meta carries the field, so an old
Thread is "unobserved", not "no". Fields are absent when the window is empty. `RoutingDecision`
gains optional `repaired: true`, set in `modelDecision` when it changed the output;
`ThreadMeta` gains optional `noOwner`, `llmError`, `repaired`, written from the committed decision in
`domain/thread-state.ts` on both the creation route and `order.routed`, and cleared when a new turn
starts. All additive; old readers ignore them.

Fix `whyNot` attribution at the same time: when a runner-up lost only on the tiebreak, say which
term decided it instead of `description score 5 < 5`.

### 7. Eval fixtures

Add to `routing-fixtures.ts`, as recorded expectations:

- the narration-comma case (unicast `billing`) — now `clear: true`;
- a pure-comma two-task case that stays unicast, documenting the new rule;
- explicit broadcast cases (≥2), including a body that says "message everyone" without the flag —
  that must **not** broadcast (contract, asserted);
- negation (≥2) and prompt-injection (≥1) cases marked `clear: false` (recorded misses);
- CJK abbreviation cases (≥2) marked `clear: false`, with a comment naming the known tokenizer gap;
- a ≥30-candidate noise case: one clear owner, 30 decoys sharing unrelated words, exact target
  asserted;
- the existing no-owner samples keep their recorded top-k expectation.

`tests/routing-eval.test.ts` keeps asserting every `clear: true` case passes, and adds an explicit
assertion that the narration-comma case is unicast. `routing:eval` prints clear-set and
hard-sample accuracy separately (分子/分母), so a rules 100% is never presented as overall accuracy.
The paid LLM sample gate stays manual and documented; CI continues to run rules only.

## Acceptance

1. Narration comma → unicast `[billing]`; bare-`and` two-owner case → multicast; `as well as` case →
   multicast shared body.
2. `noOwnerDecision` keeps `router: "rules"` and any `llmError`; a rules abstention is never
   attributed to the LLM; targets/candidates/variants are empty.
3. Equal description: `waitingFor` loses to idle; full `activeOrders` loses to idle; a higher
   description score still wins despite being busy; missing `activeOrders` is not treated as empty.
4. Duty held by two rosters in one channel: reason names both addresses; across channels: reason
   names both channels and both addresses.
5. The four rates and their `sampled` counts on a constructed window; old meta without the fields
   reports `sampled: 0`, not a fake zero.
6. Explicit broadcast still reaches every eligible target; "message everyone" in the body does not.
7. ≥30-decoy case selects the exact owner; hard samples are reported, not asserted green.
8. Existing clear rules cases stay green (`npm run routing:eval`); `tsc` passes.

## Non-goals

- No rules abstention (criterion 6, documented no-go).
- No CJK dictionary work in this slice (records the gap; a separate design can add a synonym table).
- No change to explicit addressing, follow-up, escalation, broadcast or front-door semantics.
- No hard exclusion by load, no cross-channel delivery, no paid model run in CI.
