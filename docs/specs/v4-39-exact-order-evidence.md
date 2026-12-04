# Keep evidence on its original Order

Round 63 correction for #289/#300. Two isolated scripted reproductions on round 62 exposed identity loss outside the observer's already-correct ordinary `observer/read` path:

- An Agent asked for work, got a failed Order with a recorded decline, and followed up successfully. `order/result` for the exact original IDs reported `done` even though it returned the original decline and no final answer. This can affect the orchestrator and an observer reading a Thread it asked itself.
- A parent finished its first Order while linked work was still running. The requester followed up in that parent Thread. When the child finally closed, the parent journal stamped the existing `subthread.closed` note with the new parent Order ID, not the one that authorized and links the child.

## Approaches

- Tell the model to disregard status and do extra reads or rely on the latest parent. This leaves contradictory machine evidence and invites wrong attribution.
- Correct both existing projections at their source. Read the exact selected result's status and write the child close under the parent Order that the child names. Reuse existing identifiers and event shapes rather than introducing a second record.

## Contract

- For the Agent `order/result` RPC, keep exact Thread/Order validation and asker-only authorization. Use the selected Order projection from `orderResult()` for status, replies and reports, with exact journal declines as before. Require the exact creation or replacement-creation journal record, not just cached identity or metadata. If evidence is missing, refuse with the same not-found contract instead of claiming `done`; a valid recorded result without a reply still succeeds. An old failed Order stays failed; an old cancelled/replaced Order stays cancelled; a successful follow-up stays done. Preserve observer roster/channel authorization and the ordinary `observer/read` route.
- For `subthread.closed`, require both parent IDs from the child Order. Resolve the exact parent against its named Thread and check that both the Thread and exact parent Order are owned locally, including historical local rows without `orderHost`. An existing link does not need new delivery or ownership proof. The envelope Order ID is that exact parent, even if the current parent turn has advanced. Do not guess from current `parent.orderId` if the exact parent is missing or mismatched. Preserve the existing single system note per child Thread (this is not a per-Order review manifest), exact `childOrderId`, preview bounds, and the exclusion of the question-only clarification publication; the actual answer Order can still close normally. The note can advance Thread-level content activity, but must not change the newer parent's replies, answer, or status. Do not rewrite history or change which consumers get events; no Web layout, tool schema, digest, routing, or automatic review change.

## Checks

1. Using a registered asker, create a failed result with a decline, then a successful follow-up. Verify exact tool/API read of each, and include an older cancelled result or a replacement case. A non-asker is still refused. Run the existing observer exact-result controls.
2. Complete a local child of parent Order A after parent Order B starts in the same Thread. Assert the single durable note refers to A and the exact child, never B; the latest parent metadata and answer are unchanged. Keep existing one-note-per-first-child, clipping and clarification tests. No paid calls.

This is evidence correctness, not an assertion that a real observer identified the contradiction or that a requester can see which work it reviewed. The live-model and typed coverage gates in [v4-35](v4-35-observer-evidence.md) remain separate.
