# Plan: one rule for what a person writes

Design: [`2026-12-24-cafe-one-input-rule-design.md`](../specs/2026-12-24-cafe-one-input-rule-design.md). Failing test first; related tests per step; one commit per stage.

1. **Sync.** `POST /api/team-sync` `{rosterDir, dryRun?}` is the only sync; `POST /api/team-start` `{rosterDir, members}`; both in `SUPERVISED_WRITES`. An invalid file has no effect. Delete `stopUnsafeTeamWorkers`, `discoverInvalidOwner`, `savedRosterAncestor`. `team stop` resolves from applied rosters. `barista start --member` refuses ignored options. Protocol 11.
2. **File format.** One suggestion module in `packages/protocol`; authored strict schema, `check(raw)`, `resolve`, `CafeFileError`; map it once in the CLI and once in the HTTP layer; drop `collect`. Fix the silent readers: restore, Claude session host, pi `/cafe-team`, `start-next`.
3. **API bodies.** `readBody(req, schema)`; raw readers private; every body route converted; strict `CreateOrderParams`; `cafe_ask` blanks; route table test.
4. **Documents.** `rules/teams.md`, `rules/clients.md`, `rules/core.md`, `code-map.md`, skill references, guides, release notes.
5. **Checks.** Typecheck, full suite, web check, plugin tests, independent code review, walk-through of design §6 with the packed build in a scratch Home.
6. **Release.** 0.3.0, `gate:release`, merge, push, CI, restart the local daemon, doctor, tag `v0.3.0`, handoff.
