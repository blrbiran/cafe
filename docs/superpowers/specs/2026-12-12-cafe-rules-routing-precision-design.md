# Rules routing precision (#333)

Revised after independent review. The first release changes automatic rules routing when someone matches, and improves duty ambiguity diagnostics. Explicit addresses, the team front door, follow-ups, escalation and caller-requested broadcasts use their existing routing paths.

## Fan-out based on clause ownership

A comma can introduce context about one task. For example, a billing question that mentions a CSS change in a trailing clause should still reach billing alone. Whole-message candidate scores cannot establish that each candidate owns a separate part.

Apply the same keyword scorer to each part of a supported two-clause input. Keep the best candidate only when its positive score is unique. If the two matches differ, route to those two candidates. A third candidate with a strong combined score cannot displace either part's best match. For a supported verbatim split, deliver the exact clause text to each target. For a weaker conjunction such as a single bare `and` or `as well as`, corroborate that the two parts have distinct owners and deliver the shared text to retain context. All other matched questions use the existing whole-message winner. For English conjunctions, require a task or symptom cue in both parts; `Compare Billing and Search latency` contains two names but only one task. These cues are deliberately conservative and do not constitute a natural-language parser.

If no candidate matches, retain the existing bounded fallback. The independent review found that valid Chinese abbreviations and sparse roster descriptions can score zero, including on an LLM failure. Treating zero as evidence of no owner would discard questions that still have an owner. A model's explicit abstention remains a separate outcome.

## Duty diagnostics

Keep the existing scope and failure codes. Present the actual rosters that hold the requested duty, their channels, and the visible, reachable member addresses when known. An ambiguous duty still has an empty target set. A caller can resolve it with an explicit member address, or choose the relevant channel when the rosters use different channels.

## Evidence and remaining work

The regression cases cover a narration comma, a third high-scoring candidate, proven verbatim variants and the existing two-owner shared-body requests. The offline evaluation retains its original baseline cases and adds the narration-comma regression. Privately delivered variants continue to use the existing per-recipient assignment path.

Availability and waiting signals, routing-stat denominators and paid model quality gates remain open. They need real examples that measure improvement without lowering description-match quality or making missing observations look like zeros. No default LLM changes are implied by this rules slice.
