# Cafe routing and result admission

Round 120. Covers routing accountability (#333), model decision diagnostics (#331), the existing receipt boundary (#332), and explicit pending results (#304).

## Architecture

The route names intended recipients. The assignment, delivery and receipt events describe what happened. The owner reducer settles an Order from committed assignment facts. Keep these boundaries and reuse the existing exact-Order report path. A new receipt table would duplicate journal facts and require a migration. A prompt-only change could not establish delivery or result semantics.

## Routing

On a fresh scope miss the daemon returns reachable alternatives and neutral text. A CLI recommendation, where it has verified team context, may only point to the matching channel. Otherwise the person chooses. Scope, explicit addresses, the front door, follow-ups and linked work retain their routing contracts.

Use existing availability signals to order candidates with equal descriptions, ahead of the existing idle and decline tie-break. Do not send dialog titles to the model. Share the conservative task-clause and mechanical partition checks across rule and model paths. When a model proposes inadmissible parts, retain original text. Test exact target sets and delivered text in the offline eval. A zero keyword score cannot distinguish unfamiliar work from a request with no owner. Keep bounded fallback for real or uncertain requests, including Chinese abbreviations. Even a short greeting can be a deliberate connectivity test. Do not add a failure enum value under protocol 7 because predecessor Host validators would reject the entire event.

Model abstention and malformed-output fallback retain their current contracts. Add optional structured downgrade evidence for model broadcast, capped fan-out or an invalid partition, in that priority when several apply. Keep `whyNot` bounded. Count downgrades from the current route already projected into recent Thread rows. Per-rate denominators, automatic paid runs and UI redesign are separate work.

## Collection

The negotiated policy already folds a committed receipt into `acked`, including heartbeat-first at admission. The grace reducer skips only `pending` under this policy. The legacy path may also skip `acked`. No receipt set or extra writes. Keep the feature advertisement off pending the existing installed-package matrix, including managed fallback, mixed replicas and restoring the owner backup.

## Explicit pending result

Reuse the protected assignment, journal append and report authorization. A separate Agent RPC `order/defer` prevents an old daemon from silently treating the declaration as a final result. A new client also checks its negotiated capability before sending. Only a protected recipient of a live exact Order, on that Order's owner Host, can declare that the result is pending. Limit the first slice to unicast with one current target, outside a linked child or clarification. A linked child's close is already a wake signal to its parent, so giving that path a pending result requires separate wake and completion semantics. Use the existing close event and report workflow. The declaration must carry nonblank bounded text and no attachments. Same-content retry returns success from the committed declaration, even after close or a later turn. Changed content conflicts. A first declaration after cancellation, expiry, replacement or ordinary close is refused.

Persist the declaration on the accepted final reply, using the existing final-accepted reference on TLS. A pending reply is the producer's explicit status, distinct from an actual result. Exact readers derive pending from that Order's accepted replies and report facts. The latest Thread row caches the same folded fact and clears it on a new turn. A matching report resolves pending, even when its text equals the declaration. A late ordinary answer must not erase pending. Waiters use their existing bounded report wait, and display that a report may still arrive. No inferred prose, new scheduling obligation, post-close cancel, or expanded authority. Pi/OMP must skip its immediate human report when submitting a declaration and expose later reporting via the exact IDs. Older read-only views can omit the marker. Cross-Host authorship stays refused until owner admission is negotiated there.

## Verification

Exercise unfamiliar requests and short connectivity checks, CJK and comparison splits, tie ranking, alternatives with more than one team, and exact-set/per-recipient evaluation. Exercise downgrade carry on the route and reset on a new turn. Check legacy versus negotiated grace and ordinary schema 12. For explicit pending, test durable retries, differing text, cancellation, another turn, authorized report, writer restart, and the Pi tool path. Independently review the final branch before merge. #392 has a separate design review. #376 remains evidence-only.
