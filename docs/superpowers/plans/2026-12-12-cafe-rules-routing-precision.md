# Rules routing precision plan

The independent review narrowed the slice to [clause ownership and duty diagnostics](../specs/2026-12-12-cafe-rules-routing-precision-design.md). It identified valid zero-match questions and the existing shared-body contract for some two-owner requests.

1. Reproduce the narration comma and the third strong candidate cases in `routing-rules.test.ts`. Keep the existing two-owner and explicit-broadcast controls.
2. Share the keyword scorer between the full body and each candidate clause. Require distinct, uniquely matched owners. Keep the existing private delivery validators for a verbatim split and retain shared text for less strict delimiters. Add the narration case to the offline evaluation.
3. Assert a zero-target result when a duty is ambiguous across two rosters. Return the actual holders and channels from `resolveDuty`, and use them in the existing diagnostic.
4. Run rules, channel, team and private-delivery tests and `npm run routing:eval`. Preserve original fixture expectations unless a changed contract explicitly calls for review.
