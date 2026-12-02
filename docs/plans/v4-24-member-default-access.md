# Plan — v4-24 member default access (r50, #282)

Spec: `docs/specs/v4-24-member-default-access.md` rev.2. TDD per step; one commit per step.

1. **protocol** — `memberAccess(member, roster)` + lexical dir overlap in `packages/protocol/src/index.ts`
   (browser-safe). Tests `tests/member-access.test.ts` (table, overlap, order independence, README).
2. **supervisor/daemon** — `effectiveMemberAccess(member, roster)` delegates; all call sites in
   supervisor (scopes, startTeam writers + launch spec, syncTeam revoke/restart + preflight,
   stopUnsafeTeamWorkers) and daemon (`restoreLocalRosterWriteScopes`); `launchHash` hashes the
   declared access (old normalization); `startTeam` refuses a running worker whose launched access
   differs; `syncTeam` revokes (not blocks) a read-only worker that must now write; `restore` reports
   swallowed start errors. Tests in `tests/supervisor-team.test.ts` / new `tests/member-default-access.test.ts`.
3. **playbook** — `rosterEntries` effective access; `teamContextFor` + `cafe team context` pass
   `self.access`; `renderTeamPlaybook` read-only variants, orchestrator line, roster marker.
   Tests `tests/playbook-boundaries.test.ts` + daemon registration case.
4. **CLI** — `team status` access column (local roster only, text + JSON); start/sync notice.
5. **docs** — README/README_zh, v4-11 pointer, ADR-0005 note.
6. Verify: typecheck, web build, full suite, routing:eval, test:release; independent code review.
