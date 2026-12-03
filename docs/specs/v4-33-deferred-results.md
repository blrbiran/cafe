# v4-33 Deferred Order results

Design proposal for #304, revised after independent review. The first increment makes explicit late reports unambiguous; the pending-result protocol below is a separate, unshipped design.

## User-visible behavior

A member may finish its current model turn while an external task is still running. The requester should see that the member is waiting for a result, know which task it is waiting for, and receive the result in the original conversation. For example, after the member starts a test run, `cafe thread` shows “Waiting for result · test run 482” and the deadline. When the run finishes, the same conversation shows the final answer.

The existing playbook tells members to wait within the turn or say that they have no result. Round 58 also added an exact-ID path for late reports on closed Orders. This covers manual recovery when the member knows the IDs. The automatic hint remembers one completed Order, so it cannot establish which of several background tasks produced a completion notification.

## Approaches

- Keep the model turn open until the work finishes. This remains the simplest path when the runtime can wait and the member can stay occupied.
- Keep the present `done` state and improve the late-report hint. Exact IDs still help, but a requester cannot tell whether a result remains outstanding. An unrelated or newer Order can also supply the wrong hint.
- **Recommended for asynchronous work.** Let the member explicitly register an outstanding result against the exact Order before it releases the turn. Cafe can then show a pending result and accept completion from the same delivery. The classification comes from the explicit operation.

## First increment: explicit late reports

The existing report path already accepts both exact IDs, including during a newer run, when called without `finalResult`. If either report field is present in that form, require both IDs to be nonempty; malformed report selectors must never fall through to an interim reply on the active Order. For backward compatibility, keep accepting `finalResult: true` with an exact report pair when no active Order is being answered. Resolve that pair before looking up any legacy delegation binding; a closed child Thread may have an unrelated follow-up delivered to the same member. A lone `reportOrderId` cannot select a report via a delegation hint. `finalResult` with explicit report fields during an active Order remains a refusal; the supported form there omits `finalResult`. Bare `finalResult` and the legacy child-Thread selector continue to report the delegated parent when no active Order applies. This increment does not infer what a background job belongs to or add a pending state.

## Follow-on: pending-result protocol

Start with a single verified adapter on the same Host as the Order origin; reject a remote defer before any state change. OMP has a runtime-provided job ID on `async-result.details.jobs[]`; do not assume the Pi background-tasks extension offers an equivalent field. Do not enable either integration on source evidence alone. Keep ordinary reporting available elsewhere.

1. A Pi or OMP member handling a single-target Order declares that it is awaiting a result. The declaration carries a short explanation and an explicit correlation reference, such as a background task ID. The daemon binds it to the active `threadId`, `orderId` and authorized delivery. The member should declare it only once a specific external task has started and the completion can be correlated. The runtime can accept new work after the daemon acknowledges the declaration.
2. The origin daemon records the declaration durably and keeps the Order open with a machine-readable pending-result projection. CLI text, JSON and the Web conversation use that same state. A bounded `cafe ask` or `cafe wait` can stop waiting and return the original IDs with a pending-result explanation. Expiration follows an explicit deadline validated by the daemon and bounded by the existing Order hard limit. A heartbeat cannot extend that deadline.
3. Complete using the exact Thread and Order IDs and the matching delivery. Where the runtime supplies a stable task reference, bind it at declaration and use it to recover the exact IDs for the completion. With no unambiguous match, keep the result unsubmitted until the member can identify the original Order. Pi and OMP support should be demonstrated with their actual completion signals before claiming automatic correlation for either runtime.
4. The origin daemon decides races among completion, cancellation and expiration using the recorded Order state. Repeated declarations or submissions of the same result are idempotent. A deferred Order can complete once. A report on a cancelled or expired deferred Order is rejected even after reconnect or restart. Persist the pending state through daemon restart. If the worker or external task is lost, the requester can still cancel or see the deadline expire. A notice from a newer Order cannot change the association.
5. The owner journals the declaration before acknowledging it. Once confirmed, the extension suppresses its ordinary run-end reply/decline, and ordinary disconnect/recovery does not redispatch the deferred assignment or rearm its heartbeat lease. At completion, check the absolute deadline even if the timer has not fired. Suppress post-close report/reply/override paths for this deferred assignment; reject follow-up while it is open, and reject or atomically supersede it on exact replacement. A conflicting completion after the first acceptance returns an error; a retry of the accepted completion returns the same acknowledgement. The adapter must avoid feeding completion text into another Order's auto-final reply even if it arrives during that Order's run.
6. Cross-Host delivery is deferred to a later design requiring owner acknowledgement and relay capability checks. The playbook's existing wait-or-explain rule continues to apply where the feature is unavailable. Ordinary replies, exact-ID reports on already closed ordinary Orders, and delegated work retain their existing behavior.

## Follow-on review gates

1. Capture the real event sequence for two jobs in one runtime session, one completing while a different Cafe Order is active. Record the ID exposed when the job starts, the ID on completion, and which hook sees the completion before its contents enter the model context. OMP source batches multiple jobs in one message and allows ID reuse across session epochs: correlate individual entries in the owning session, not the most recent message or a bare global ID. Use an isolated runtime profile and no paid model calls without approval. The current Pi `LONG-DONE` ledger evidence proves the symptom, not the adapter contract.
2. Write a separate state-transition spec and independently review it before changing the wire protocol. It must define what happens with a lost declaration acknowledgement, a cancel/replacement racing a completion, and a restart with an expired pending Order. Record the exact ACK and idempotency behavior. Keep the job persistence guarantees separate from the journal's pending-state recovery.
3. Design the requester projection only after those two gates: one documented status across API, CLI and Web, without implying that the task is active or that normal transport reconnect resurrects the job.

## Acceptance

- Register two deferred Orders for one member, then complete them in reverse sequence with an ordinary third Order in between. Both results appear exactly once under their original Orders. The third answer stays with the third Order.
- Check that the requester sees the pending state before completion in CLI text, JSON and Web. A bounded wait returns the IDs and the pending state. A normal final answer still reports `done`.
- Restart the daemon between declaration and completion. Cancel one deferred Order and expire another. Neither accepts a late result. A different member and a mismatched correlation reference are refused.
- Deliver the first completion during the third Order's turn and replay it after a lost acknowledgement. Verify one answer when the text matches and refuse a different payload. Check that `--wait-timeout` preserves the pending Order and that `--timeout` retains its cancellation contract. Check that a mixed-version or cross-Host attempt does not release the active Order. The real Pi `LONG-DONE` scenario remains open until tested with an adapter that matches Pi's actual completion signal.
