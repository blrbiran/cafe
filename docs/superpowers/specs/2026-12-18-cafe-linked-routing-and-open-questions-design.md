# Linked-work routing from the event, and open questions on the parent (#397)

Status: proposed 2026-12-18 (Round 149). Supersedes the delivery half of the [clarification acceptance design](2026-12-17-cafe-clarification-acceptance-design.md): no source resend obligation and no separate destination receipt protocol.

## Problem

A person asks on Home A; a member on Home B publishes a clarification (or any linked child) for that Order. Two user-visible failures:

1. **The question never reaches Home A.** On the Root, `Store.appendEvent` decides which Hosts receive a Thread (`thread_hosts`) at the moment each row is written. The parent's Home is found by `Daemon.parentOrderHost(threadId)` from the Root's own copy of the parent creation. If the Root does not hold it at that moment (the parent reached B over a direct link before A's upload reached the Root, the Root pruned it under its retention, or it was tombstoned or rejected there), Home A is not recorded. Nothing re-evaluates the decision later, and a closed question produces no later row that could join it. The existing log shipping is otherwise sufficient: source rows are durable, the receiver commits before it advances its position, and duplicates are dropped by event ID.
2. **The parent reads `done`.** The parent's task projection (`projectTaskStatus`, `projectThreadTaskStatus`, `pendingChildCount`) excludes unanswered clarifications by design (they are not work). Nothing else carries them, so `cafe threads`, `cafe inbox`, `cafe thread <parent>` and the Web parent card show the parent as finished while a question waits. Only `--children` and `follow` reveal it.

## Design

### Routing is a fact of the creating event

The Host that creates a linked Order (`parentThreadId` set, first turn of the child Thread) already resolved the parent to authorize the link. It writes the parent creator's Home into the Order:

- `Order.parentHost?: string` — `eventHostId ?? host` of the parent Order's creation, the same key `parentOrderHost` derives today. Set only on the first turn of a linked Thread; ordinary Orders and follow-ups carry nothing (zero bytes added to them).

On the Root, the relevance hook receives the envelope. It prefers the derived host; only when derivation finds nothing does it use the declared `parentHost` of an `order.created` row, and only if that key is a Host the Root knows (an enrolled identity or a connected child). Events from an older publisher have no field and keep today's derivation.

Trust: the field only adds a receiver for the publisher's own Thread. A publisher could already disclose its own Thread to anyone it routes to; a receiver still applies its existing checks (tombstones, identity, catch-up evidence). The Root does not treat the field as authority for anything else.

Consequences: no new table, protocol method, receipt or resend obligation. The question reaches the requester's Home through the same durable log as all other events, including when the Root holds no parent. The fix applies to every linked child, so the requester's task view of delegated work on other Hosts no longer depends on the same accident.

Existing misses (older publishers, already-closed questions) are repaired by the explicit known-ID catch-up from Round 148, which stays.

### One rule for "a question is waiting for you"

`ThreadMeta.openQuestions?: number`, derived on read beside `pendingChildren`: the linked clarification children of the projected scope (whole Thread when thread-scoped, exact Order otherwise) that this Home could answer now — first turn, the asker was delivered the parent (`linkedParent`), the parent was created on this Home, and the derived state is `awaiting`. That is the evidence `answerClarification` needs, so a counted question is always answerable here and a stray child naming someone else's parent never counts.

Cost: the projection already loads the child rows for the page. Only clarification children on their first turn pay the state check (one answer lookup and the parent delivery check); other children pay nothing. On a partial child view the count is a lower bound, which is safe for an attention signal.

Only the parent's Home judges a question, so the Root's value is never used as the count. The Root's task-status row lists the IDs of first-turn clarification children it holds for that parent (`questionIds`). For an ID the Home does not hold, the Home starts the existing known-ID catch-up in the background (deduplicated, bounded per page). When it commits, the normal child push refreshes the parent and the local count includes it. A question that never reached the Home through an old publisher or old Root therefore appears without anyone opening `--children`, and an unverifiable one never appears.

Consumers use the one field:

- CLI `formatThreadRow` (used by `threads` and `inbox`): a parent with `openQuestions > 0` reads `needs your answer`.
- `cafe thread <parent>`: one line with the count and `cafe thread <id> --children` to see the questions and their `cafe answer` commands.
- Web `bucketOf`/`outcome`: such a parent is active and reads the existing “Waiting for your answer” text. `mergeProjectedMeta` preserves the field across raw live pushes like `pendingChildren`. Like child cards today, an asker going offline or returning changes the count without an event; the next projected refresh corrects it.

Task status itself is unchanged: an unanswered question is still not work. `openQuestions` is attention, not completion.

## Non-goals

No offline answer storage (an asker that is offline shows `expired: the asker is offline`, and becomes answerable again when it returns), no new requester inbox table, no schema change, no protocol version bump (optional fields only).

## Verification

- RED→GREEN with a real miss mode: in the three-Host TLS fixture the Root prunes the closed parent under retention before the member asks; the question still commits on the owner Home with the same event IDs, and the owner can answer it. The existing missed-publication modes keep simulating an older Root/publisher and still exercise catch-up.
- Self-healing: with routing disabled at the Root (old publisher/Root simulation), listing the owner's threads starts the catch-up and the parent then reports `openQuestions: 1`.
- Projection: a parent whose only linked child is an awaiting clarification has `openQuestions: 1` in list, detail and channel pages; an accepted or expired question gives 0; a child naming a parent its asker was never delivered gives 0; a delegated child still counts in `pendingChildren`, not in `openQuestions`.
- CLI row and detail text; Web bucket and outcome; merge preservation.
- Multi-Host stress and write-page gate (the change touches the Root relevance write path): ordinary Orders must not change pages per Order.
