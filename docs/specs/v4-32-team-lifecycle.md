# v4-32: Which members run is computed, not stored; a terminal takes a member over (r58)

Ledger: #311, #305, #306, #315, #318, #317, #307, #302 (doctor). Owner decisions 2026-12-03 (round 58).

Status: **rev.1** (draft for independent review).

## 1. Problem

v4-31 made `team-sync.json` the running team, with one boolean per member, `wanted`. Eight code paths
write `wanted: false`, each for a different reason: a person's `team stop`, a sync that found the member
missing from the file, an interrupted sync, a safety stop of an invalid roster (two paths), `team
remove`, a member blocked by a path problem, and the default for a member never started. Once written,
the reason is gone, and `syncTeam()` reconstructs it with a guess
(`previous?.wanted === false && !previous.restartWanted ? false : changedWanted || runningBefore || …`).
The ledger shows the guess failing and the state outliving the team:

- **#311** A member removed from `.cafe` by a sync loses its record; written back, it is treated as a new
  member, and new members are not started (v4-31 D2). Only `team start` brings it back, and nothing says so.
- **#305** `team prune` deletes the tombstone but not the sync record. A record left `wanted: true` by an
  older build restarts a purged team on the next daemon start; every record, live or not, is listed by
  `/api/team-rosters` and warned about by `doctor` forever (`sy`, `sy2`, `t69b`, …).
- **#315** `team remove` only checks registered members and never stops a process; a worker still
  starting registers afterwards as an `inRoster: false` member of a removed team.
- **#306** The remove conflict says "run `cafe team stop` first"; `cafe team stop <team>` takes the team
  name as a member name of the roster found from cwd, stops 0 and exits 0. Any unknown name does the same.
- **#318** `team sync --help` says it starts no process; it stops, restarts and starts. There is no
  `--dry-run`.
- **#317** `team prune` decides "no open Thread" from the newest 200 Threads of the channel.
- **#307** `rosterDrift()` compares the whole spec, including `gitTree` (derived from disk, not
  writable), but lists only named fields, so a `gitTree`-only change reports `differs` with no lines and
  `doctor` prints "differs from the running team ()".
- **#302 (rest)** `cafe doctor`'s identity check reads the nearest `.cafe` without the v4-31 copy redirect,
  so inside a worktree it describes the stale copy and recommends `--dir <copy>`.

The owner also asked for a terminal to win over a headless worker of the same member (today a TUI
opened for a headless member is refused with a misleading `team_launch_mismatch`).

## 2. Rules

### 2.1 State: the person's intent, nothing derived

`team-sync.json`, per roster directory (realpath):

```
{ rosterRootId, rosterDir, committedHash, spec,              // unchanged
  members: { <name>: { launchHash } },                       // `wanted`/`restartWanted` removed
  stopped?: string[],                                         // names a person stopped (team stop)
  held?: string[],                                            // names a safety stop holds until the next good sync
  pendingSpec?, intent? }                                     // unchanged (interrupted-sync machinery)
```

- **`stopped`** changes only by a person: `cafe team stop [members]` adds (all headless members of the
  synced spec when no names are given); `cafe team start [members]` removes the started names (all when
  none are given). A name stays in `stopped` while it is absent from the file, so "stop w2, drop w2 from
  the file, add it back" keeps w2 stopped (#311 criterion 2, ledger r87 probe).
- **`held`** is written only by the safety-stop paths (`stopUnsafeTeamWorkers`, an interrupted stop
  recovered with no pending spec). It means "the file could not be trusted; do not bring these back until
  a sync succeeds". The next committed sync clears it. A restart does not.
- Nothing else persists a stop. A sync that removes a member, restarts it, or finds it blocked leaves no
  trace; the next sync/restore recomputes.

### 2.2 One function decides who runs

`desiredMembers(state, heldByTerminal)` = headless members of `state.spec` − `stopped` − `held` − members
a terminal currently holds (2.6). Every reader uses it: sync, restore, `team start` (all), status, the
`--dry-run` plan, doctor, `/api/team-rosters`.

- **Sync** commits the file as `spec`, recomputes `launchHash`, clears `held`, keeps `stopped`, then
  stops workers not desired (not in the file, safety revocations as today), restarts desired workers whose
  launch settings changed, and **starts every desired member without a worker**, one by one. A member
  that cannot start lands in `notStarted` with the reason; nothing throws past the commit (v4-31 kept).
  This replaces D2: **a member added to the file starts on the sync that adds it.** A roster synced for
  the first time starts all its headless members.
- **Restore** (daemon start) starts the desired members of every synced roster from its spec (v4-31 D1
  kept: never from the file; owner check against the synced spec; drift only logged). A member a terminal
  holds is skipped (it is not registered yet at restore; a terminal that reconnects later takes it over
  again, 2.6).
- **`team start`** (no sync): refuses in drift as today (409). Otherwise it removes the named members (all
  when none) from `stopped` and starts the desired ones not running. On a roster with no sync state, a
  start of named members records the whole file (v4-31) and puts the **unnamed** headless members in
  `stopped`, so a person who started one member is not given the others.
- **Crash restarts** inside the supervisor are unchanged (backoff, give-up as `failed`). A `failed`
  worker counts as present for sync, as today; `team start` retries it.

### 2.3 Migration

On first read of a state with the old shape: `stopped` = headless members of `spec` whose `wanted` is
`false` and `restartWanted` is not true; `wanted`/`restartWanted` are dropped; written back on the next
write. Owner-approved: nothing that is stopped today starts after the upgrade. `doctor`'s `team roster`
check names stopped members of a matching roster as info ("stopped: dev2 — `cafe team start dev2` brings
it back") so a member stuck by the old rule is visible.

### 2.4 Lifecycle of a record (#305, #315, #317)

- **`team remove`** (local Host): stops the team's supervised headless workers itself (registered or
  still starting), ends their in-flight Orders like a takeover (2.6, reason "the team was removed"),
  writes the tombstone, then **deletes** the sync records of the team's roster directories. It refuses
  (409) only while a **TUI** member is online: "team T has terminal member(s) open: orch, dev; close those
  terminals first". The removal reply says `stopped N member worker(s)`. A removed team's sync never
  revives it (unchanged).
- **`team prune`** also deletes any sync record of a purged team (safety for records written by older
  builds).
- **Daemon start** drops sync records whose team has a tombstone or no team record at all on this Host
  (a team that was removed and purged by an older build), and records whose directory no longer exists
  and have no worker; each drop is one log line ("dropped the sync record of <dir> (team T was
  removed)"). This clears `t69b`, `sy`, `sy2`, … on the live Root. A missing directory with a live team
  record is kept (it may be a mount that comes back) and keeps warning.
- **`team prune`'s open-Thread check** asks the store whether the channel has any Thread in
  `routing`/`delivering`/`working`, by an indexed existence query, not a page.

### 2.5 Stopping by name (#306)

- The positional names of `cafe team stop` are members of the roster found as today. A name that is not a
  member of that roster is refused (exit 1): "dev9 is not a member of team T (members: …)". With no roster
  found from cwd and no `--dir`, a single name equal to a team on this Host stops that whole team (its
  synced roster directory from `/api/team-rosters`), printing "stopping team T (roster <dir>)".
- The daemon refuses `DELETE /api/baristas?team=1&member=X` with 404 when X is not in the synced spec and
  has no worker, so other clients get the same answer.
- With 2.4, `team remove` no longer sends people to `team stop` for headless members; its only conflict
  names terminals.

### 2.6 A terminal takes a headless member over

- A TUI that registers as member M of a published team, where M is declared headless, is accepted when its
  directory is M's validated member directory (realpath, as for TUI members) and its roster settings
  match the running team (`memberLaunchHash` of the synced spec, computed for headless members too). A
  directory or settings mismatch keeps today's refusals with their own words ("open this member's
  terminal in …/dev2", "this terminal runs an older cafe extension …").
- If M's headless worker is running: the daemon ends M's in-flight Orders as declined with
  `unavailable: true`, `started: true` (when the Order was acked) and reason "the member was taken over
  at its terminal; ask again", stops the worker, and answers the TUI's registration with the retryable
  `member_already_online` ("dev2 is handing over to this terminal"). The extension already retries; it
  registers once the worker is gone (bounded by the grace period). The extension shows "cafe: taking over
  dev2 from its background process…" then the normal status.
- While the terminal is registered, M is held: sync/restore/start do not start M's worker, and the
  supervisor never relaunches it. The hold is live state (the registry), not stored.
- When the terminal disconnects (and stays gone past the ordinary reconnect window, so a reconnect is
  not a handover), the daemon asks the supervisor to start M if it is desired. The member returns as
  headless with its roster access.
- The terminal runs with its own runtime settings, like TUI members (the TUI access notice applies).
- A member declared `mode: tui` is never started headless (owner: no backfill).

### 2.7 What people see

- **`team status`** (and `--json` `members[].run`): each headless member reads one of
  - running (as today);
  - "stopped by you — `cafe team start <m>` brings it back" (`stopped`);
  - "in a terminal now — returns to the background when that terminal closes" (held by a terminal);
  - "held after a safety stop — `cafe team sync` brings it back once the file is valid" (`held`);
  - "should be running, not running — <last start error or 'starting'>" (desired, no live worker).
  TUI members: "offline — open its terminal to bring it online" unchanged.
- **Web Teams drawer**: the same five states in plain words (zh/en), from `/api/teams[].roster[].run`
  for local teams (no paths).
- **`team sync`**: help "apply the .cafe roster: start, restart and stop member processes so the running
  team matches the file (members you stopped stay stopped)". `--dry-run` asks the daemon for the plan
  (`POST /api/baristas` sync with `dryRun: true`): `would stop`, `would restart (settings changed)`,
  `would start`, `stays stopped (you stopped it)`, `cannot start: <reason>` (path/overlap preflight);
  nothing is written or started, no publish. The access notice lists only members that will run.
- **Drift (#307)**: `gitTree` (and any other field computed from disk at parse time) is removed from both
  sides before comparing. If the specs still differ but no field is named, the drift lists "other
  settings" rather than nothing; `rosterDriftSummary` never yields "()".
- **`cafe doctor` identity (#302)**: uses the same discovery as `team status` (nearest `.cafe`, copy →
  synced root with the note, `next:` naming the root).

## 3. Not changed

- v4-31 D1/D3/D4 and the r57 owner decisions (start refuses in drift; unreadable running roster shown;
  worktree copies refuse for sync/start/stop; zh field names).
- Interrupted-sync `intent`/`pendingSpec` recovery and relocation.
- Safety revocations in sync (path, access narrowing) and write-scope reservations.
- Plain Baristas in `baristas.json`.

## 4. Tests

- Supervisor: #311 sequence (sync without w2 → sync with w2 → w2 started); person stop → omit → re-add →
  still stopped; new member started by sync; first sync starts all; start of named members on a fresh
  roster stops nothing and leaves the others `stopped`; `team start` clears `stopped`; safety stop holds
  across restore until a good sync; migration of an old state (wanted false → stopped; restartWanted
  true → not stopped).
- Restore: desired only; held-by-terminal skipped; record of a removed/purged team dropped with a log.
- Remove: stops a worker that has not registered yet (ledger r83 probe shape); refuses only for online
  TUI members; deletes the sync records; prune deletes leftover records.
- Prune open-Thread check beyond 200 Threads (natural follow-up flow, no SQLite edits).
- Stop by name: unknown member → exit 1; team name with no roster in cwd → stops the team; daemon 404.
- Takeover: TUI for a headless member stops the worker, ends its acked Order unavailable/started, then
  registers; worker comes back after the TUI disconnects; TUI in the wrong dir is refused as today; a
  `mode: tui` member never gets a worker.
- Sync `--dry-run` lists stop/restart/start/stays-stopped and changes nothing.
- Drift: gitTree-only difference → matches; unnamed difference → "other settings".
- Doctor in a worktree copy uses the root.
- Regressions: v4-31 suites, team-sync-recovery, team-relocate, #184, #288, #282, plain Barista restore.
