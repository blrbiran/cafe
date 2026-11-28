# Parent cancel cascade

## Problem

Cancelling a Thread closes only the Order that carries the cancel. Linked child
Threads created by the orchestrator (`parentThreadId` + `parentOrderId`) keep
running: their agents spend tokens, and because a child's terminal result is not
written back to the parent (#194), the result has nowhere to go. The user asked
to cancel "this task", which in their model includes work delegated from it.

## Intended behavior

- **Scope.** An explicit owner cancel of a parent Order also cancels the current
  open Order of every linked child Thread — `parentThreadId === parent.threadId`
  and `parentOrderId === parent.orderId` — that this daemon owns and still
  tracks as `open`. A child Thread's follow-up inherits the same parent link, so
  cancelling its current open Order is in scope; the parent's own follow-up
  Orders are not.
- **Terminal threads are traversed.** A child Thread that is already
  `done`/`failed`/`cancelled` may still contain an open grandchild. The cascade
  walks linked child Threads breadth-first regardless of their own status, so a
  delegated grandchild is not orphaned. The queue is deduplicated by
  `(threadId, orderId)` and depth-bounded.
- **Local ownership is proven by live tracking.** A child Order is cancellable
  locally only when it exists in this daemon's `tracking` with `status ===
  "open"` and `order.from.host === this.host`, and its canonical creation is on
  this Host. `ThreadMeta.from.host` alone is insufficient: the metadata is
  replicated for remote children, and a clarification's answer Order is created
  on the parent owner's Host.
- **Remote children are reported, never impersonated.** A linked child Thread
  with no locally owned open Order is returned as `{ threadId, orderId, host }`
  when its current Order is known. The daemon does not emit `order.cancelled`
  for another Host's Order. Cross-Host cascade needs a relayed attestation and
  is out of scope for this checkpoint.
- **Pending clarifications are not cancelled.** A clarification Thread is
  created already `done` (its question is the result), so there is no open Order
  to close. Instead, cancelling the parent makes the pending answer moot:
  `answerClarification` refuses a parent Order that is cancelled or closed. A
  late human answer cannot create a new linked Order after the cascade.
- **New linked work is refused after cancellation.** `createOrderInner` rejects
  a linked child whose parent Order is cancelled or closed.
- **Recursion and idempotency.** Cancelling an already-cancelled parent keeps
  the existing `stale_order` response; the cascade runs only for the successful
  first cancel and never emits a second `order.cancelled` for a child. A
  concurrent child cancellation closes each child once: recheck `status ===
  "open"` immediately before emitting, and skip a child already closed.
- **Authority is a documented delegation.** The parent's owner (human owner key,
  connector, local operator, a registered Agent cancelling its own Order, or an
  anonymous protocol customer on the original connection — the existing cancel
  principals) may cancel a linked child Order that it does not directly own.
  This is a new delegated authority, recorded in the handoff §4 decisions. It is
  reachable only through the internal cascade enumeration, never through a
  caller-supplied child ID, and it does not weaken the Host/owner checks for
  any other event.
- **Events.** Each local child gets `order.cancelled` and `order.closed
  {status: "cancelled"}` with the same authenticated actor as the parent. The
  event carries an optional `reason: "parent_cancelled"` so a future
  owner-principal check can distinguish a derived cancel from a forged one.
  `by` keeps its existing meaning (the child Order's asker; `operator` for an
  operator).
- **Replace and close are not cancels.** `order.replaced` and timeout-driven
  `order.closed` never trigger a cascade; only the explicit cancel path does.
- **CLI and API.** `cafe cancel` prints the parent, local children it
  cancelled, and any child it could not reach (with its Host). JSON adds
  `cascaded: [{ threadId, orderId }]`, `notInThisDaemon: [{ threadId, orderId,
  host }]` and `partial: true` only when non-empty/truncated. An older daemon
  returns `{}`; clients treat a missing field as empty. The cancel handler stays
  synchronous (local store only), so the HTTP route is unchanged.
- **Interaction with cross-turn status.** Cancelling the latest follow-up does
  not cancel an earlier turn's child, so the Thread keeps reporting `working`
  until that child ends. This is deliberate and recorded.

## Approaches

- **Chosen:** local cascade in the owning daemon, with explicit reporting of
  remote children and a documented delegated authority. It needs no new wire
  capability.
- Rejected: issuing `order.cancelled` for a remote child from the parent's
  daemon. The child's Host has no proof that the parent's owner may cancel it;
  that would weaken #223's ownership checks.
- Rejected: only warning and leaving all children running. It leaves the exact
  orphan-result problem #139 reports.
- Rejected: cancelling a pending clarification Order. It is already closed; the
  append-only journal drops a second terminal event. Refusing a late answer is
  the auditable equivalent.

## Review decisions

- Cascade the child Thread's *current* open Order; do not stop at the first
  linked Order, and do not touch the parent's own follow-up Orders.
- Traverse terminal child Threads to reach open grandchildren; dedupe by
  `(threadId, orderId)`.
- Keep `stale_order` for a second parent cancel; "idempotent" means no duplicate
  child events, not a success response.
- Report incomplete enumeration with `partial` instead of claiming all children
  were reached. A non-Root daemon with an offline Root may not know every remote
  child; that is reported, not hidden.
- The new delegated cancel authority is recorded in the handoff; it is not a
  silent widening of caller-supplied cancellation.
- Keep the cancel handler synchronous; do not query the Root inside it.

## Acceptance

- Parent with two linked children (one `done`, one `working`): the working child
  becomes `cancelled` and the done child has no new event.
- A `done` child with an open grandchild: the grandchild is cancelled; the child
  keeps its original events.
- A child Thread with a follow-up: its current open Order is cancelled and the
  parent link stays intact.
- A linked child owned by another Host appears in `notInThisDaemon` with its
  Host and stays unchanged; a truncated enumeration sets `partial`.
- A pending clarification is excluded; `answerClarification` after the parent
  cancel is refused; a new linked child after cancellation is refused.
- Cancelling the parent twice returns `stale_order` and emits no child events.
- A concurrent child-owner cancel and parent cascade close the child once.
- A replacement or timeout close does not cascade.
- A peer or Agent cancel attempt for an Order it does not own is still rejected
  with `not_order_owner`.
- Recursive grandchildren terminate and are each cancelled once; a diamond link
  is deduplicated.
- CLI text and JSON cover both lists; MCP ignores additive fields; existing
  cancel, replacement and clarification tests stay green after updating the
  second-cancel expectations.
