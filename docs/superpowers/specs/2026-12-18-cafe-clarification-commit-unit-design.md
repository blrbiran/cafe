# Clarification publication commit unit

## Outcome

Keep a clarification understandable after a restart: for an exact known-ID import of a new question, its creation and successful closure must both commit with the resulting Thread row, or neither must be new. An already-held exact creation may be completed; a conflicting Thread, close-only damaged history, or mismatched publication is not repaired by this slice. It neither acknowledges delivery to the sender nor changes inbox or compatibility claims. This is the first transaction slice of the reviewed clarification acceptance design; sender obligation, unsolicited destination receipt, and requester inbox remain separate acceptance steps.

## Approaches

Do not wrap two `recordEvent` calls in a generic transaction: `ensureLogOpen` and publication/replay expect to run outside it. Do not introduce a new wire event or refactor the ordinary ingest hot path. Instead use a narrow publication operation for the already verified pair, backed by the existing append/projection functions, with an explicit durable transaction and only post-commit notifications. Keep legacy event kinds and preserve their original envelope fields and append order.

## Boundaries

- Only authenticated or already-supported legacy Root catch-up of a verified clarification pair takes this path. Keep the existing current-link, exact parent, parent delivery, source/host identity, event collision, tombstone, horizon and known local creation/close checks. Recheck local facts after flushing any preceding group, with no awaits until the single commit. Preserve the existing compatibility policy; do not add bypasses for a foreign sender or accept a different event type.
- Use a scratch projection (copy a held row, never mutate a cached object before commit), shared pure Thread reduction, and Store append/Thread writes in one synchronous transaction. Prepare the journal epoch outside it. Include attachment metadata, if carried, using the existing persistence rule. Indexing, JSONL and log shipping use the Store commit hook; cache/known-order updates, live pushes, and staged replay come only after COMMIT. A rejected or failed commit must not leave `seen`, hot metadata, or outgoing live messages that prevent retry. Handle or reject unsupported special side effects explicitly, with no silent partial projection.
- Existing known-ID catch-up remains a repair, not proof of delivery from a browser fetch, Root visibility, or a cursor. Never return acknowledgement of source delivery here. Ordinary events, answer acceptance, other links, schema, and capability advertisement are unchanged.

## Independent review disposition

Scope the unit to an initial question with no executable targets, assignment references, answer marker or collection policy. Check the same source host on both envelopes; on TLS require the publisher identity recorded by the original delivery and check any supplied origin against it. Retain the existing plaintext fallback only for plaintext catch-up. Recheck after preparing the epoch. Read exact raw publication candidates with a bounded ambiguity sentinel, and require a matching current first-turn projection when a creation is held. Reject a journal-only conflicting creation. Send live notifications in append order after installing the terminal projection; then retry held causal work with post-commit failure reporting.

## Evidence

Extend the three-Host missing-publication fixture with a real deferred SQLite constraint at the destination COMMIT. Observe both event IDs and the Thread row from an independent connection, plus no in-memory metadata/live event after failure. Remove only the fixture fault and retry the same envelopes; re-read both events and the terminal metadata. Cover already-held creation, competing exact IDs, retained wire fields, and existing answer and replication behavior. Independently review the transactional seam and the no-regression checks before implementation and merge.
