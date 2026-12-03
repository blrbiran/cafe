# v4-32 implementation plan (r58)

Order matters: state first (everything reads it), then the API, then the actions, then takeover.

## Stage 1 — state model (supervisor.ts)
- `TeamSyncState`: `version: 2`, `members[name].launchHash` only, `stopped?`, `held?`.
- `migrateState()` on read (2.3).
- `desiredMembers(state, holds)` helper; replace every `wanted` read:
  sync commit, `restart` decision, wanted-but-not-running loop, restore, `syncedRosters`,
  `persistExplicitStarts`, `stopTeam`, `unwantTeam` (→ `dropTeamRecords`), intent recovery paths.
- `personStop(rosterDir, names?)` writes `stopped`; internal `killMembers` does not.
- `holdMembers(rosterDir, names)` writes `held`; only a committed sync clears it.
- Relocation moves the state to `toPath`.
- Per-roster async lock; sync/start/stop/remove/backfill/takeover use it.
- Tests: migration (unstarted, restartWanted), #311 sequence, person-stop persistence, held across
  restore, start clears stopped.

## Stage 2 — API + CLI reads (server.ts, main.ts, team-roster.ts, doctor.ts)
- `/api/team-rosters`: `desired`, `stopped`, `held`, `run` (no `wanted`).
- `/api/teams[].roster[].run` for local teams.
- `team status` / `--json` / `team context`; doctor `team roster` (ok + stopped line).
- `team start`: send every selected name; daemon clears them from `stopped`.
- `team stop`: validate all names; team name fallback; no silent 0; daemon 404.

## Stage 3 — sync --dry-run + help (#318)
- Daemon: `dryRun` plan without side effects (no quarantine/safety stop/publish).
- CLI: `--dry-run`, help text, access notice lists only will-run members.

## Stage 4 — remove / prune / records (#305, #315)
- remove: under lock, TUI-only refusal, end Orders, stop workers incl. waiting, wait groups,
  delete records by spec name+channel, `revocation_pending`.
- prune: delete records of purged teams.
- daemon start: drop records safely (before baristas.json loop, remove its team entries,
  `team-sync.dropped.json`).

## Stage 5 — takeover (protocol + client + daemon + extension)
- `loadAgentIdentity` sends `memberLaunchHash` for headless members too.
- Registration gate until the supervisor is attached.
- Claim-first takeover (loopback, not CAFE_HEADLESS), orders ended from the store, group wait,
  retryable `member_already_online` with `handover: true`.
- `CafeClient.connect` waits and retries on `handover` (all runtimes).
- Disconnect window → backfill via restore path; claim expiry.
- `teamContextFor`/playbook: terminal-held is host-managed.
- Tests listed in spec §4.

## Stage 6 — batch integration, full suite, live checks, handoff