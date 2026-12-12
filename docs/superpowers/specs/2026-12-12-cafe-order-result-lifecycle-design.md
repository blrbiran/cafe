# Cafe Order result lifecycle

Issues #304, #336 and #332. Draft for independent review. Cafe currently closes an Order after answering it, even when delegated work remains open. A runtime can also end a turn that has no result yet. Consumers need to know whether the answer arrived, whether results are still expected, and whether another assignment was stopped before it started.

## Contracts

- Keep Order settlement and task result progress distinct. `order.closed` records the outcome of the Order; its `linkedOpen` is a historical count at close, potentially a lower bound on a child Host. Current progress comes from the exact Order's committed task view, including later delegates and reports. Unavailable remote evidence stays unknown.
- The first display slice (#336) consumes the existing close snapshot and current task view. Default Thread and exact Order history show the count as historical. The wait result preserves existing terminal statuses and can say how to follow an outstanding report. A matching report or newer conclusive task view wins over the close snapshot. `--json` changes, if needed, are additive.
- A normal final answer remains terminal. A producer with known pending work must express it explicitly. Keep the existing explicit late report path for an already-closed Order. Any general defer contract must bind the producer, exact Order, deadline, cancellation and durable result before promising automatic delivery. A future runtime that cannot wake a deferred worker can still report that this run has no result. Reply wording carries no authority over lifecycle.
- During the protocol-7 ingress slice, explicit `collect:any` and omission still use the existing first-answer grace. Explicit `collect:all` still waits for every outcome within the existing limits. For the subsequent versioned contract, choose to keep acknowledged targets outstanding under `any` once another target answers. Grace then cuts off only targets without committed receipts. The caller may wait longer than first answer plus grace, up to the existing deadline. Start with same-Host shared-body fan-out. Validated complete splits can default to `all` in a later slice. See the [multicast design](2026-12-12-cafe-multicast-collection-design.md) for eligibility, restart and mixed-version gates.

The initial display slice is only an annotation on consumers that already hold the exact committed event: `cafe thread` timeline and CLI follow. Say “N linked tasks were open here when this Order closed.” Do not infer current progress, change exit status or deliver a promise. Exact-result API and Pi/MCP propagation remain a separate slice until completeness and historical selection are specified. An unavailable exact-task projection cannot supersede historical evidence with a current completion claim.

## Independent review disposition

- #336: use explicit exact Order scope when following a streamed closure. Only use the snapshot as historical evidence. Tests must prove prior-turn counts don't leak and a known matching report can suppress redundant follow advice. No `order/result` contract change in this slice.
- #304: durable cancellation and exact-once completion are not properties of the existing explicit late-report channel. They still need a producer-bound defer design and restart proof. Keep current producer and wire semantics.
- #332: preserve explicit collection intent at CLI and standalone MCP ingress under the existing daemon contract. Release the new same-Host shared-body policy only after owner admission and journal replay preserve the accepted set across cutoff, deadline, cancel and replacement. Gate automatic splits on actual private delivery and effective-policy handling. Gate cross-Host rollout on authenticated capabilities and installed mixed-version evidence.

## Implementation sequence

1. Show existing evidence (#336) with tests for a historical close, a different follow-up, and report arrival while waiting. No new stores or events in this slice.
2. Preserve explicit `any` and `all` and omitted collect in CLI and standalone MCP. Prove the emitted requests and existing settlement and idempotency contracts. The [multicast design](2026-12-12-cafe-multicast-collection-design.md) defines the separate behavior, split-routing and cross-Host releases.
3. Design durable explicit defer separately if current `taskStatus` and reporting cannot express the required ordinary background job. Prove the same Order can be cancelled, restarted and eventually receive one result, including a producer that disconnects. Until this is known, keep the existing late-report protocol and avoid a new transitional state with no reliable way to finish it.
