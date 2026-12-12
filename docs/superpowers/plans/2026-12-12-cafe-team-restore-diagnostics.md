# Local team restore diagnostics implementation plan

> **For agentic workers:** implement the reviewed #335 reporting slice independently of changes to write authorization.

**Goal** Tell a local operator why the daemon skipped a saved team's desired members on startup and how to recover them.

**Design and review** The independent Round 117 review accepted using the Supervisor's existing in-memory skipped-restore record. Attach structured causes and affected names to the loopback `/api/team-rosters` view, consumed by CLI status and doctor. Use the existing authorization checks as the source of facts. Keep raw errors in the daemon log. No new saved state, registry fields, network messages, Web API changes or authority refreshes.

**Constraints** Preserve the behavior of intentional stops, held members, terminal takeover and a worker's own crash. Scope checks can fail for a member that is not itself desired, so distinguish the blocker from the affected members. Include only currently desired members whose restore was skipped. Reuse the existing clearing points on new restore, successful worker start and roster removal. An unknown failure directs the user to logs. The operator verifies the current directory before reauthorizing or applying a roster.

## Steps

- [x] Extend the replacement-directory, stale-grant and changed terminal-device fixtures in `tests/supervisor-team.test.ts`. Assert the structured code, affected names and blocker, no worker or write-authority change, and that a successful explicit retry clears the diagnostic.
- [x] Use `TeamPathError` (cause plus blocking member) in errors from existing path and reservation checks. In `Supervisor.restore`, capture that code before logging the original exception. Make `syncedRosters` project `TeamRestoreFailure[]` only for affected desired members whose last restore was skipped. Expose it via the existing loopback-only handler.
- [x] Use one CLI renderer for doctor and team status. Offer `paths --stale`, a roster inspection plus explicit `sync`, or the existing grant-listing and trust workflow as appropriate. Include the diagnostic in `--json`. Exercise a fresh daemon over a replaced directory, verify the status and doctor output and no new information in `/api/teams`.
- [ ] Retest a wholly missing roster and the combined physical reboot cases, including a deliberately stopped member in the affected roster.

A real machine restart, stable filesystem identity, changed launch hashes, interrupted roster operations, and automatic session identity remain separate acceptance work.
