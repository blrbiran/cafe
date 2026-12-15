# Team cards show current work

A team card and its drawer answer whether the team has people online and work in progress. A channel's retained failed Thread total is a historical outcome, not a current health warning. Remove its red badge in both places. Keep the roster, currently open count, member waiting, partial view and roster-file warnings. Keep existing API outcome counts and the conversation history; changing the meaning of a shared field would silently break consumers. Do not add a card request, timer, derived client count, schema migration or per-Order write.

## Alternatives

- Keep the badge with a “retained history” label: less ambiguous but still permanently colors a healthy roster and cannot lead to an action.
- Replace it with a recent number everywhere: requires a new bounded query and expiry semantics on the roster path. This has different update triggers and is not a roster fact.
- **Remove historical outcomes from the current roster surface.** Team actions already open the channel, where conversation outcomes retain their meaning. A later channel diagnostics surface can have a separate, accurately labeled recent count if the read path supports it.

## Recent-outcome proof gate

A recent number must mean exact Orders with a committed failed close in the explicit window, not current Threads updated in that window. A later turn must not erase an earlier in-window failure; cancellation, activity after close, and duplicated delivery must not add to the count. The existing by-channel activity index is not an index over Order closes. The journal can seek an exact Order's close but has no close-time/channel range seek. Don't approximate with a capped page, reintroduce an all-events time index, or add a synchronous write for every Order. Before shipping that detail view, compare a narrow failed-close-only access path with read-side alternatives in a sparse and dense fixture; prove the scan bound and write-page cost, late replica coverage, a useful exact-result link, and compatibility without taking over the independent collection migration. Until then, preserve the existing channel conversation history instead of reporting a number we cannot substantiate cheaply.

## Independent review disposition

The visible open count is scoped to a channel at the last roster fetch, can be shared across rosters, and can be partial on a child. This change neither guarantees a live count nor changes refresh behavior. Keep the channel action. No current index provides a bounded per-Order failure window: a later turn or late activity can hide or move a Thread, and reading its whole journal grows with history. A future proof must include two failed closes on one Thread followed by a success, exact-window boundaries, replay/late replication, and navigation to the failing Order rather than merely the latest turn.

## Acceptance

Pass a mixed-release response containing historical failures, current open work and roster status. The card and opened drawer show the returned open count, waiting and partial state but do not announce a historical failure; the channel action still works, with no extra /api/teams fetch on unrelated activity. Existing /api/teams and /api/channels outcome count tests stay unchanged. English and Chinese use the existing labels for remaining fields.
