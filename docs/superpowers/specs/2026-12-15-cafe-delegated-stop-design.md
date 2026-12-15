# Stop one delegated task run (#399, #401, #397)

## Goal

A requester can explicitly stop delegated work after the front door sends its final reply. Preserve the Order's result, preserve later and earlier runs, and never require the requester to become a local operator. Distinguish stopping work from ending a local wait. Share task facts, not the permission rules for separate actions.

## Alternatives

- Improve stale-order errors and require local operator cancellation: useful diagnosis, but leaves real work running for ordinary requesters.
- Treat the Thread as a broad cancellation authority or rewrite the closed parent's status: ambiguous across turns and owners, changes historical replies, and could stop work outside the requested run.
- **Persist an exact-run stop intent separately from the Order lifecycle.** Reuse exact parent links, ownership evidence, and existing Order cancel actions. Do not add a second general workflow engine.

## Scope and semantics

- A new explicit Stop targets `(threadId, orderId)`. Convenience UI may offer the visible run, but sends both IDs. Exact earlier runs are allowed when authorized; no implicit cancellation of earlier work. Existing exact current-open cancellation, replace, deadlines, Ctrl-C and compatibility APIs keep their meaning. Stopping a run preserves its front-door final answer and can coexist with its closed `done` Order.
- Authorize the original requester's durable principal on the originating Host of the exact run, or existing local operator when explicit. A parent link is lineage, not a bearer capability. No direct caller-supplied child IDs confer authority. For peers, the action must carry verifiable origin authority and exact linkage; the child owner rechecks that evidence before writing its own cancellation. No fabricated remote events or completion from a send attempt. Use negotiated capability/mixed-release refusal if needed; decide representation and historical identity proof before enabling cross-Host writes.
- One durable intent per exact run. Commit it before dispatch and stop admitting new descendants or answer-driven work for that run when the authority is known. Recheck after async route/admission and serialize against local commit; any already authorized in-flight child must be included in reconciliation. Withdraw pending clarifications for the stopped run without overwriting their publication or past answers. A repeat request returns current outcome, not duplicate events. Reload pending intents after restart and reconcile on reconnect; remote work not proven stopped remains pending/unknown, even across mixed versions. Distinguish a child Order cancelled durably from confirmed host-runtime interruption; do not promise impossible cross-Host atomic stop.
- Walk indexed exact parent pairs with a bounded queue, deduplicate pairs, and use current exact Order/tracking lookup rather than scanning active Orders for each child. Terminal nodes may have live descendants; child follow-up/root relationships must not silently hide an older active branch. Do not use a truncated page as proof of absence. Continuations must be bounded and resumable if needed; reset/retry is safe only when rechecking exact current state. No global scans or new write amplification on ordinary Orders and list pages. Verify plan and load before claiming scalability.

## Delivery slices

1. **Read and safety prep.** Shared read-side clarification state/labels in CLI and detail; requester inbox needs bounded selection by original requester, never N+1 lookups. Prevent manual delete in the presence of known dependent work or answerable clarifications, including older turns; scope the guard to manual delete and leave safe leaf deletion and retention unchanged. Use the exact parent's affirmative manual tombstone for existing orphan diagnostics, not missing replica/retention. Any claim of whole-tree/cross-Host safety must account for incomplete proof, known remote hosts, deletion/admission ordering and bounded traversal. Do not auto-cancel as part of delete.
2. **Durable stop.** Define and prove admission and intent persistence, binding to authorization, restart reconciliation and UI receipts. Local and remote cases are separate evidence gates. Before that, a more useful stale-order diagnostic is not closure of #399. Do not introduce unverified network authority, wire event, or stale local projection as a substitute.

## Independent review disposition

Only the clarification read-side slice is ready without a new admission contract. Give recorded answers precedence; an authoritative `accepted` projection must not be offered as answerable even while the stored turn counter lags. Use local, exact manual tombstone evidence to explain a stranded unanswered question, distinct from retention and missing replicas. Keep requester-inbox selection for a bounded authenticated parent-ownership query, not a client-side fan-out or a new global scan.

A delete guard alone is not a full fix. Warm parent caches and historical owner proof can outlive manual deletion. A fence must reject new linked admissions at commit, including inherited follow-up, replacement after awaits, and answer/retry. An unanswered clarification itself has a dependency. For safe global absence, a child-page miss is not enough: a remote grantee can still present valid earlier delivery evidence. No change to retention, no automatic delete-with-cancel, and no inference from a missing linked row.

The current index returns the current row of each child Thread, so following only that Order loses grandchildren attached to older turns. Before durable stop, derive and prove exact lineage for historical child turns and specify the boundary when retention erased an intermediate edge. Use stable `(created_at, thread_id)` continuation and prove bounded reads with many siblings/unrelated active Orders. Define owner-side receipt and admission at each sampled boundary before authorizing cross-Host mutations. A restart or duplicate receipt must continue the same exact intent. No product change in either direction based on this review alone.

## Acceptance

Exercise exact-run authorization with two owners/turns, a closed front door with work, terminal child with live grandchild, duplicate request, lost receipt, owner change/replaced IDs, pending and accepted clarification, and parent restart before child effects. Deny late delegation after an accepted stop; reconcile initial races. Off-host, confirm correct owner writes, retry after disconnect, and show partial status on older/unreachable peers. Delete cannot orphan known child work; a proven old deletion is not shown as waiting for an answer; an unavailable replica isn't treated as deleted. Add same facts across CLI/Web/ordinary inbox where applicable. Load with many unrelated open Orders and a deep enough graph to catch per-node scans or accidental unbounded synchronous work.
