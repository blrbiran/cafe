# v4-16 — Clarification answerability (#244)

Status: draft for independent review. Not implemented yet.

## 1. Problem

An escalation clarification is a sub-Thread that exists **after** its parent Order usually closes
(`daemon.ts:3132-3133`: an escalation is created after its parent Order closes by design). Two
independent defects make such a clarification permanently unanswerable while the Web keeps showing
it as "in progress":

1. **Answer path is gated on protected assignment evidence.** `answerClarification`
   (`daemon.ts:3488-3490`) throws `assignment_pending` whenever
   `tlsContext.network && (!parentAssignmentId || !recipientHostId)`, where `parentAssignmentId`
   is looked up with `protectedIdentity = true` (`daemon.ts:3485-3486`). A member that registered
   **without** a durable resume proof never gets `order.delivered { protectedIdentity: true }`
   (`recordAgentDelivery`, `daemon.ts:4392`), so a TUI/omp member started by hand — the common
   dogfooding path — can escalate but can never be answered. The error is a protocol code with no
   actionable text.
2. **Web bucketing has no exit.** `bucketOf()` (`packages/web/src/outcome.ts:24-34`) puts every
   `clarification && turns === 1` Thread in `active` unconditionally. Once the Thread is terminal
   and its events stop, nothing ever moves it out, so it occupies "In progress" forever
   (observed: a clarification stuck 66 h).

The parent Order's own status is **not** the criterion: an escalation is meant to outlive it.

## 2. Decision (user, 2026-11-30)

**Answerable = the asker still resolves to a live instance** (including a roster successor). The
parent Order's status never decides answerability. A clarification that cannot currently reach its
asker is *expired*, not "in progress", and says so in readable words. It becomes answerable again
if the same roster identity comes back — the state is derived, never sticky.

Direct member addressing (`cafe ask --to <member>`) stays available; the Web stops showing member
addresses (separate issue #126).

## 3. Design

### 3.0 What the observed case actually was (measured, 2026-11-30)

The stuck clarification `01M8E3Q5WZ0Q2NZE9XMFQQQZKZ` was written on **2026-11-27**;
`order.delivered { protectedIdentity: true }` only appeared on **2026-11-28**. Two gates therefore
refused it, and both had to change:

- the ownership gate (`not_owner`) required the protected delivery — a legacy journal has only the
  plain one;
- the attestation gate (`assignment_pending`) required the protected delivery's assignment id.

A test that rewrites a fresh parent Thread the way a 2026-11-27 journal looks (strip
`,"protectedIdentity":true`) fails on both gates before the change and passes after it. A member
registered without a durable resume proof still gets a protected delivery (registration always
carries a `resumeProof`), so that was *not* the trigger — the age of the journal was.

### 3.1 Answer evidence

The attestation (`parentOwnerAttestation`) proves to a *remote* Host that the answer comes from the
parent's human owner. It stays required for cross-Host delivery. What changes is which delivery it
is derived from:

- Take the parent delivery to the asker with `protectedIdentity` **if it exists** (durable
  identity, unchanged path).
- Otherwise take the plain delivery to the asker on its own Host. A delivery that never carried
  protected identity cannot be required to produce it; the owner-key gate
  (`human-owner:<parentOrderId>` + `wasDelivered(parent, meta.from …)`, `daemon.ts:3459-3463`) is
  unchanged, so this grants no new authority.
- If neither delivery exists, or the recipient Host has no enrolled identity while TLS is on, the
  answer cannot be attested: fail with `clarification_expired` and text that says to ask again in
  the original conversation.

`missingClarificationEvidence` (the receiving-side validator) is unchanged: it still rejects a
mismatched or fabricated attestation and still asks for the missing Order/delivery evidence.

### 3.2 Derived state, not a stored one

Add an optional `state` to the clarification block of `ThreadMeta`:

```
clarification: { orderId, question, acknowledged?, state?: "awaiting" | "accepted" | "expired" }
```

The daemon computes it where the meta is projected (`summaryMeta` / `projectTaskMetas`), only for
`clarification && turns === 1`:

- `accepted` — an answer Order is journaled (`order.created` with `clarificationRecipient`) or
  `turns > 1`.
- `awaiting` — no answer yet and `liveRequester(meta.from)` resolves (live Agent, or a roster
  successor on the same Host).
- `expired` — otherwise.

Derived on every read: a member that comes back flips `expired` → `awaiting` with no repair job,
and nothing is written to the journal.

### 3.3 Errors

- `answerClarification` on an unresolvable asker: `requester_offline`, message "the member who
  asked is offline; your answer has not been accepted. It can be answered while that member is
  online." (unchanged code, clearer text).
- Missing/unattestable evidence: `clarification_expired`, message naming the original conversation.
- A cancelled parent keeps `conflict` (existing).

### 3.4 Web

- `bucketOf` keeps a single-turn clarification in `active` only while `state !== "expired"`.
  `expired` maps to a distinct bucket `expired`, rendered as "clarification expired — ask again in
  the original conversation" in `outcome()`.
- `Feed` gets an `expired` filter chip next to `needs_report`, and the In-progress count is
  unchanged (`active` only).
- The Clarification card (`Conversation.tsx`) hides the form and shows the expired explanation when
  `state === "expired"`, instead of letting a person type an answer that will be refused.
- Older daemons send no `state`; the client treats a missing `state` exactly as today (no
  regression for mixed versions).

## 4. Tests

- `tests/clarification-restart.test.ts` (extends #208): a member that registered **without** a
  resume proof escalates and the answer is accepted (today: `assignment_pending`).
- New: with no live requester, the meta reports `state: "expired"`; when the roster successor
  registers, the same Thread reports `state: "awaiting"` without any write.
- New: `answerClarification` with no delivery evidence at all → `clarification_expired`, and the
  message names the original conversation.
- Web: `bucketOf` for `{clarification, turns: 1, state: "expired"}` → `expired`; `awaiting` →
  `active`; missing `state` → `active` (legacy).
- Regression: cancelled parent still refuses; an answered clarification (`turns > 1`) still leaves
  `active`.

## 5. Out of scope

- Auto-expiry by age (the user chose delivery-based expiry, not a timer).
- Reassigning a clarification to a different member.
- #197's reporting path (separate).

## 6. Open questions for the reviewer

1. Is deriving `parentAssignmentId` from a non-protected delivery safe for the TLS contract, given
   the attestation is still validated end-to-end and the owner key is still required?
2. Should `state` live on `ThreadMeta` (replicated) or be computed only in list responses? A
   replicated `expired` would go stale on the Root when a member restarts.
3. Does `liveRequester` cover a TUI member that disconnected but whose AgentRecord is still
   `offline` in the registry — i.e. does the flip back to `awaiting` actually happen?
## 5a. Review outcome (independent review, 2026-11-30)

The review confirmed two defects in the first implementation and corrected one premise:

- **Fixed — successor addressing.** `clarificationRecipient` was the Thread's original `from`, while
  the attestation and dispatch targeted the live successor. The delivery guard then dropped every
  successor answer after journaling it (a 200 from the answer endpoint hid this). The recipient is
  now the resolved live instance; the restart test asserts the successor actually receives the body.
- **Fixed — receiving validator.** `missingClarificationEvidence` still required the protected
  delivery, so a legacy journal would have staged the answer forever. It now accepts the plain
  delivery when no protected one exists; the attestation still proves parent, requester and
  assignment.
- **Fixed — live push.** The UI push carried raw meta without `state`, and the Web merge replaced
  the projected clarification, so the card flickered back to In progress. The push now carries the
  derived state and the Web merge preserves it.
- **Rejected — "members register without a durable proof".** Every client sends a `resumeProof` on
  register (`packages/protocol/src/client.ts`), so a member always has `agent-proof` and a
  protected delivery. The observed failure was the legacy journal, not a non-durable client.
- **Rejected — "a replica Host cannot judge".** A person may answer only where the Host holds the
  parent Order (`parent.from.host === this.host`), so the parent-holding Host is the judge; the
  guard now keys on that rather than on `meta.from.host`.
- **Remaining, untested:** a cross-Host (TLS) answer and a genuine `requester_offline` flip on
  disconnect. The suites run plaintext by default, so those paths are not exercised.
