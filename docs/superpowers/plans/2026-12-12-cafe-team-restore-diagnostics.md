# Local team restore diagnostics implementation plan

> **For agentic workers:** implement the reviewed #335 reporting slice independently of changes to write authorization.

**Goal** Tell a local operator why the daemon skipped a saved team's desired members on startup and how to recover them.

**Design and review** The independent Round 117 review accepted using the Supervisor's existing in-memory skipped-restore record. Attach structured causes and affected names to the loopback `/api/team-rosters` view, consumed by CLI status and doctor. Use the existing authorization checks as the source of facts. Keep raw errors in the daemon log. No new saved state, registry fields, network messages, Web API changes or authority refreshes.

**Constraints** Preserve the behavior of intentional stops, held members, terminal takeover and a worker's own crash. Scope checks can fail for a member that is not itself desired, so distinguish the blocker from the affected members. Include only currently desired members whose restore was skipped. Reuse the existing clearing points on new restore, successful worker start and roster removal. An unknown failure directs the user to logs. The operator verifies the current directory before reauthorizing or applying a roster.

## Steps

- [ ] Extend the existing replacement-directory and stale-grant fixtures in `tests/supervisor-team.test.ts`. Assert the structured code, affected names and blocker, no worker or write-authority change, and that a successful explicit retry clears the diagnostic. Include a missing roster directory and unchanged behavior for hand-stopped members.
- [ ] Use `TeamRestoreBlock` (cause plus optional blocking member) in errors from existing path and reservation checks. In `Supervisor.restore`, capture that code before logging the original exception. Make `syncedRosters` project `restoreFailures` only for affected desired members still blocked. Expose it via the existing loopback-only handler.
- [ ] Use one CLI renderer for doctor and team status. Offer `paths --stale`, a roster inspection plus explicit `sync`, or the existing grant-listing and trust workflow as appropriate. Include the diagnostic in `--json`. Exercise a fresh daemon over a replaced directory, verify the status and doctor output and no new information in `/api/teams`.

A real machine restart, stable filesystem identity, changed launch hashes, interrupted roster operations, and automatic session identity remain separate acceptance work.
