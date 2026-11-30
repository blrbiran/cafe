# Result projection correction — historical final replies and follow-up turns

Date: 2026-11-30  
Issues: #240, #241  
Status: reviewed and amended for implementation  
Related: [`2026-11-29-team-result-exit-design.md`](2026-11-29-team-result-exit-design.md), especially Rev 5. This design amends Rev 5 finding 1 only for the Thread-scoped projection when the latest Order has no qualifying child work; exact-Order projection and the timestamp comparison remain unchanged.

## Intent

Make the task status shown for existing and follow-up Threads agree with the latest Order's recorded work, while preserving the existing rule that a parent final answer written before its current child work closes is still `awaiting_report`.

The user-facing failure has two independent causes:

- Threads completed before `finalReplyAt` was introduced have no derived timestamp, so their status cannot use the timestamp evidence already present in the journal.
- A follow-up Order with no child work of its own can inherit `awaiting_report` solely because an earlier turn had agent-created children.

## Goals

- Reconstruct missing `finalReplyAt` from an Order's existing journal events without adding or changing journal events or terminal statuses.
- Make the thread-scoped projection use only the latest Order's child work when deciding whether a report is owed.
- Keep exact-Order projection behavior independent from later turns.
- Make historical backfill bounded in memory, restart-safe, observable, and idempotent.
- Keep partial child views from producing a false `done`.

## Non-goals

- Do not change the approved timestamp definition, `subthread.closed` authority boundary, or deadline behavior in the round-37 design.
- Do not infer that a final reply contains a complete answer; the existing timestamp rule remains evidence of ordering only.
- Do not change `status`, `reportedOrderId`, replies, or the event journal during backfill.
- Do not add a timer or a new task status.
- Do not change cross-Host child write-back.

## Approaches considered

1. **Backfill on reads.** Repair each Thread while serving a snapshot or detail response. This avoids startup work, but makes a read mutate metadata, complicates consistent list/detail results, and repeatedly risks work on hot paths.
2. **One startup scan into memory.** Read all eligible historical Threads at once and repair them before serving. This is simple but memory use grows with the entire database and a large installation can delay startup unpredictably.
3. **Paginated startup backfill plus latest-turn projection (recommended).** Scan only terminal metadata rows missing `finalReplyAt` in stable pages, derive the timestamp from each row's own Order journal, and write only that metadata row. Separately, scope `awaiting_report` to the latest Order's own qualifying child work. This keeps reads pure, work bounded per page, and the current-turn rule explicit.

## Behavior

### Historical `finalReplyAt` backfill (#240)

- Run the scan synchronously with the existing daemon recovery pass: SQLite reads, journal reads, and metadata writes must not yield between pages. The stable `(createdAt, threadId)` cursor therefore sees a fixed process-local database view, and a Thread cannot become terminal behind the cursor while this pass runs. Before persisting a changed row, use the current in-memory metadata object when present so the backfill cannot replace a newer live projection with the stale page copy.
- For each candidate, read only the journal events for its current `orderId`. Find the latest final reply event using the same reply interpretation as live metadata updates. If one exists, set `finalReplyAt` to that event's timestamp and persist the metadata once.
- If no final reply exists, leave the row unchanged. A rerun examines only still-missing candidates and is idempotent.
- Backfill does not append an event and does not alter `status`, `reportedOrderId`, `replies`, or child records.
- Expose the count changed by the current daemon start as `finalReplyAtBackfilled` in health/status diagnostics. The count is per-process and starts at zero on each daemon start.
- `cafe thread <id> --json` exposes `finalReplyAt`. Add `cafe thread <id> --order <orderId>` by reusing the existing exact-Order result route; extend that route with the selected Order's final replies from its journal, and print those replies, reports, and projected task status without borrowing a later turn's metadata.

### Follow-up projection (#241)

- `projectThreadTaskStatus` still returns `working` while any linked child across the Thread is open. A known failed/cancelled parent keeps that terminal status after the open-child check, even when the child listing is partial. For other parent states, a partial child view returns `unknown` even if zero children are visible; an incomplete page cannot prove that no work exists.
- Once all linked work is terminal and the parent is done, determine whether the latest Order owes a report using only linked children whose `parentOrderId` is the latest `parent.orderId`.
- If the latest Order has qualifying agent-created child work, keep `awaiting_report` when no explicit report exists and the latest final reply is absent or is not later than every latest-turn child close. A final reply after all latest-turn child closes yields `done`, subject to the existing partial-view rule.
- If the latest Order has no qualifying agent-created child work, a final reply on that turn yields `done`; earlier-turn children do not keep that completed latest turn in `awaiting_report`. If no final reply exists, preserve the existing `awaiting_report` result when earlier linked agent-created work still lacks a report. This keeps a still-unanswered follow-up visible while allowing a completed follow-up answer to close the thread projection.
- `projectTaskStatus` remains exact-Order scoped and is unchanged.

## Acceptance

- A terminal historical Thread with a final reply journal event and no `finalReplyAt` gets the exact event timestamp, one metadata write, and no journal append. A second startup reports zero backfilled rows.
- Historical rows without a final reply remain unchanged; a final reply earlier than a child close remains `awaiting_report` after backfill.
- A prior turn with completed linked children followed by a final-answer follow-up with no linked children projects `done` at Thread scope.
- A prior turn with linked agent-created work followed by a completed latest Order with no final reply remains `awaiting_report` at Thread scope; it does not silently turn an unanswered follow-up into a completed report.
- A latest turn with a child closing after the parent's final reply remains `awaiting_report`; when the final reply is later than every latest-turn child close it projects `done`.
- A partial child view on a nonterminal parent with no visible children returns `unknown`; a failed/cancelled parent keeps its known terminal status; no partial view projects `done` from timestamps.
- Exact-Order status and report evidence remain scoped to their own Order. `cafe thread <id> --order <orderId>` returns that Order's reply and task projection.

## Implementation notes

- Reuse the store's keyset-paged metadata query patterns; never add an unbounded `SELECT` or materialize all candidate ThreadMeta rows. Derive timestamps from the journal, not truncated `ThreadMeta.replies` summaries.
- Add focused protocol, store/recovery, CLI, and health API tests. The backfill query and writes must remain synchronous across pages, and a repeated run must be a no-op.
- The independent review checked ordering, pagination, restart behavior, partial views, and the no-final follow-up case; implementation review should verify those tests exercise the same boundaries.
