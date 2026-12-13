# Routing evidence for #331 and #333

Draft revised after independent review; not an implementation plan. Do not use the rules-evaluation score as model evidence. The operator should be able to distinguish intentional abstention, a malformed result, a queue that timed out before calling a model, and a multi-target recipient that missed its collection window. This does not change admission or help an operator override an exact recipient.

## Alternatives

- Parse the human-facing `reason` or count `router=llm` in recent Thread rows: rejected. Single-candidate shortcuts can say `llm`, fallback can say `rules`, the previous turn is overwritten, and reason text is not a contract.
- Own a second metrics journal or count every hop in a global counter: rejected for the first release. It duplicates routing facts and can count one decision twice on Root/child, cache retries or replay.
- Prefer optional structured facts produced at the decision boundary and interpreted from one exact Order. Measure locally first. Use the existing created/replaced/routed history and the existing settlement evidence. Decide the exact bounded read or projection after checking plans and page cost; no synchronous evidence scan on the dispatch hot path.

## Metric contract

Return separate numerator, denominator and coverage. When the denominator is zero or the relevant population is not known, rate is `null`; old rows are unknown rather than negative observations. Publish only the actual time/row coverage. Do not claim all traffic from a latest-turn window. Distinguish physical model calls from logical per-Order decisions.

- `fallbackRate`: decision fell back / Orders admitted to the model-dependent path (including a queue timeout and decisions served by a valid model cache). Explicit addresses, front doors, single-candidate shortcuts and ordinary rules-only decisions are excluded. Classify queue deadline, provider deadline/error and malformed decision at their own boundaries; do not branch on error-message text. A Child calling the Root router records one final decision at the Order owner, not another counted Order at the Root.
- `rewriteRate` and `noOwnerRate`: decisions with structured material normalization / valid model decisions; explicit abstentions / valid model decisions, respectively. A valid cached model decision inherits normalization and abstention facts but does not count as a new model call. Malformed decisions are fallbacks, not rewrites; explicit fan-out and clean address normalization are not intentional policy rewrites. Keep a separate reason for expected caps or rejected variants rather than pretending all rewrites are wrong.
- `skipRate`: evidenced skipped recipients / evidenced recipients in settled multi-target Orders. Use exact delivery/settlement facts and the version's policy; do not infer silence from missing replies or conflate declines, cancellations and after-close reports. If coverage cannot distinguish those cases consistently, present the evidence count and keep the rate unknown. No change to #332's advertising gate.

## Review decisions and implementation order

- Count only the first committed routing decision of an exact Order owned by this Home, using the decision's commit time. Replacement has a new Order ID; a backup delivery is not a new routing decision. Cancelled-before-route and refused replacement can still spend model calls, but produce no counted decision. An eventual network-wide read must deduplicate by immutable originating owner and exact Order ID. If a Root RPC times out and local rules take over, count the visible fallback once and do not infer that the Root made zero calls.
- Count a materially normalized decision at most once, even if cap and split rejection both apply. Keep reasons independently classifiable (the existing singular display reason is not exhaustive). Actual model-call counters, if added, count the `complete()` start, separately from per-Order rates.
- For skip evidence, keep legacy grace, negotiated grace and all-target deadline populations separate. Pin the assignment risk set and the exact owner event boundary before reporting a rate. Being delivered or `pending` alone does not establish receipt or completed work.
- First slice to plan: bounded existing-event read with counts of observed positive facts and actual coverage, no new writes and no reconstructed rates. If useful, a later slice may add compact classification to the existing owner decision, but must measure payload size, pages and replication bytes as well as commits. Mixed-version loss or legacy absence is unknown, not a negative sample.

## Verification before implementation

Inventory all owner paths that commit an exact decision, including reroute and replacement; define which decision is counted once. Use one replay fixture covering old rows, repeat/follow-up, cache, queue timeout, malformed output, abstention, caps, variants, and Root fallback. Compare user-facing API/CLI over the same explicitly bounded window. Decide how to transport optional facts without relying on older Hosts retaining them. Use existing tooling to verify no extra commit or history-dependent dispatch work. Keep observability fields bounded and do not persist model output, prompt text or provider secrets for this feature.

Model evaluation is separate and opt-in: freeze the hard samples and noisy roster, score raw model decision, normalized policy and exact delivered recipients/body separately, report repeat instability and sampling cost. Require authorization before a real model run. Neither a low sample count nor the rules-only CI score is a model quality gate.
