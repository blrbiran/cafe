# Explicit automatic-router abstention (#331)

## Problem and choice

The model's empty, missing, or invalid targets currently expand into every eligible candidate, and in unicast this eventually picks the first eligible Agent. That is neither an abstention nor the existing observable rules fallback. Keep three separate outcomes: valid route, intentional abstention, and invalid model output. An empty array alone is ambiguous: require the explicit model-only `mode: "abstain"` with `targets: []`, and teach that contract in the prompt. A case with plausible but uncertain owners can still use bounded fan-out. Do not add model calls to the explicit/team/front-door/follow-up/single-candidate paths.

## Contract

- Validate the object before normalizing selection. `"abstain"` accepts only empty targets and no claimed fallbacks or variants. A valid negative decision uses existing empty-target terminal processing, an additive optional `noOwner: true` field and a short fixed reason (no invented Agent). Use existing delivery-mode values and a stable failed event reason. Do not introduce a new closed-enum value that protocol-7 peers reject. It must never dispatch, call rules, or be flattened into `no_online_barista` when eligible candidates existed.
- Invalid JSON, missing or non-array targets, empty targets without an explicit abstention, unknown/non-string target IDs, wrong mode and multiple distinct unicast targets fall back through the existing rules path with `llmError`, without leaking model output into the error. Preserve distinct-ID normalization and candidate ordering for bounded multicast. A model-requested broadcast remains bounded, distinguish it in the reason; only a caller explicitly asking for everyone broadcasts. The rules policy itself (including its low-confidence fan-out) stays unchanged.
- Reuse the existing decision cache. A successful negative decision may be cached like a successful positive one; malformed fallback is not cached. Leave #334's queue budget and key redesign out of scope.
- Per-target variants are optional. For the first slice, keep them only for a two-target multicast whose selected parts exactly cover the two clauses recognized by the existing rules split. Exact but disjoint substrings could drop an uncovered instruction. If the selected parts cannot account for the whole mechanical split, omit the partition so the existing shared-body delivery stays intact. Ignore surplus non-selected keys; never add recipients. Distinguish the degradation without pretending the route failed; this is textual validation, not a guarantee of semantic independence. Do not alter collect defaults (#332).

## Independent review disposition

- A codec-compatible protocol-7 Edge that predates `noOwner` still sends to zero targets but may use its old unavailable code for the failure. The fixed `order.routed.decision.reason` remains visible. Upgrading the Order-owning Edge is necessary for the precise failure reason, not for the no-delivery guarantee. New Edge classification must preserve the marker. Replacements use their existing no-route refusal and preserve the prior Order.
- Durable routing evidence is the committed zero-target `order.routed`. Recovery settles a stranded abstention as failed, including notices; it need not synthesize a missing `order.failed` if death happened between the two writes. The ordinary path records explicit reason and failed closure.
- Accept a complete JSON object or one enclosing JSON fence; no prefix, suffix, or array recovery. Use fixed diagnostics for JSON shape failures. A partition must cover both validated clauses; otherwise omit all parts. Exercise model-to-delivery in addition to parser tests. Canonicalize a negative decision at the receiver before it can reach assignment, including contradictions in injected or remote decisions.

## Evidence

Fake model tests for abstention (and terminal Order with no assignment), ambiguous empty, unknown and mixed targets, invalid mode/cardinality, valid bounded fan-out, explicit broadcast, real copied per-target clauses, and shared-body fallback. Verify existing explicit/channel/follow-up fixtures. Add relevant offline rules eval fixtures without asserting that the rules engine interprets a model-only abstention. No paid runtime probe, protocol bump, schema migration, or prompt-interpretation-based security claim in this slice.
