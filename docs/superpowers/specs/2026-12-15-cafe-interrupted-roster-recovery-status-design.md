# Interrupted roster recovery status

This slice of [directory identity recovery](2026-12-12-cafe-stable-directory-identity-design.md) covers the restart path for a saved `team sync` intent. `Supervisor.restore` safely preserves the intent if a previous group may still exist, a validator refuses the roster, or recovery cannot commit. These branches can bypass normal `skippedTeamRestores` projection, making a fenced worker look as if it is starting and a matching roster look healthy.

## Decision

Use the existing supervisor-owned local recovery projection for ordinary restore and interrupted intent alike. Editing CLI copy alone would leave the API and its clients wrong. Persisting a parallel diagnostic record would create stale failure state; the intent is already durable and restore can observe its current result.

- During startup recovery, retain the distinct observation that the operation could not continue because prior groups have not been proved gone. Report this as a held recovery with a dedicated local reason and next step. Never imply Cafe knows the old process is still executing when its absence is uncertain.
- A failed revalidation or commit is a blocked recovery instead. Preserve an existing structured directory/permission reason where available, otherwise give the existing log-only fallback. Use local logs for raw messages. A stop that remains pending after an attempted reconcile is not classified as a validator failure.
- Attribute the fence to applied desired headless members still in an intended roster, with no running worker. Preserve a person's stop, safety hold, terminal occupancy and a positively running worker. The roster-level diagnostic stays visible even if the relevant member set is empty. A pending-only addition is not an applied worker.
- Surface the result as optional local `syncRecovery` on `/api/team-rosters`. Reuse the existing CLI recovery renderer and local run states without adding to the existing failure-code enum or changing durable `held` semantics. The explicit directory view keeps its local diagnostic when showing a remote team, without attributing local state to remote workers.
- Show the transient observation only while its intent is present. Clear it on a successful durable reconciliation, before a subsequent operation can be confused with the old failure, and on roster retirement. A worker start alone is not evidence of a completed intent.

No new durable state, process action, automatic reauthorization, replicated field, protocol, or business schema change. Confirm existing fences and revalidation run exactly as before. Stable identity, grants, reservations, and hash migration remain subject to the APFS paired evidence and rollback gates in the parent design.

## Review disposition

Replacing an intent invalidates its startup observation after the replacement is durable. A new commit that cannot apply write scopes can report its own blocker instead of inheriting the previous wait. Guidance for interrupted sync ends at `team sync` after correcting the blocker, since the intent itself still fences `team start` and relocation. A local roster diagnostic is labeled separately if directory status falls back to a published roster on another Host.

## Acceptance

In isolated fixtures, restart with a committing intent and a failing validator. Read the local roster view and see the exact desired member blocked, unrelated states preserved, no worker launched, and the intent intact. With a prior owned process group not proved gone, see held recovery instead of starting or failed; do not invoke the validator before that fence clears. Verify a later successful sync clears the observation and normally restores the member, ordinary replacement failures are unchanged, and CLI renders the same structured result rather than raw exceptions.
