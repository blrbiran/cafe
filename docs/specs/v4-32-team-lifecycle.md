# v4-32: Which members run is computed, not stored; a terminal takes a member over (r58)

> Round 186 (`docs/superpowers/specs/2026-12-24-cafe-one-input-rule-design.md`) removed the safety stop of
> an invalid roster and `stopUnsafeTeamWorkers`: a file that cannot be used changes nothing. Dry run is
> `POST /api/team-sync {dryRun: true}`. The rest of this spec stands.

Ledger: #311, #305, #306, #315, #318, #317, #307, #302 (doctor). Owner decisions 2026-12-03 (round 58).

Status: **rev.3** (2026-12-03). The implementation review added startup gating, preservation of
legacy pending intent, a removal fence across directories, a retryable handover response, and
reconciliation of registration fields. rev.1 was reviewed independently ("request changes"); folded in: migration
that starts nothing (#1), `held` written by every safety path (#2), a takeover claim that exists before
the worker dies (#3), handover wait in the client for every runtime (#4), restore ordering and the
attached-supervisor gate (#5), Orders ended by takeover specified (#6), TUI acceptance computed from the
synced spec and loopback-only (#7), relocation keeps `stopped` (#8), a person stop split from a revoke
(#9), per-roster serialization (#10), safe record dropping (#11), a dry run with no side effects (#12),
`team start` sends every selected name (#13), the API shape and its readers (#14), stop-by-name details
(#15). #317, #307 and #302 (doctor) are implemented on the branch already; §5 records what they do.

## 1. Problem

v4-31 made `team-sync.json` the running team, with one boolean per member, `wanted`. Eight code paths
write `wanted: false`, each for a different reason: a person's `team stop`, a sync that found the member
missing from the file, an interrupted sync, a safety stop of an invalid roster (two paths), `team
remove`, a member blocked by a path problem, and the default for a member never started. Once written,
the reason is gone, and `syncTeam()` reconstructs it with a guess (`previous?.wanted === false &&
!previous.restartWanted ? false : …`). The state then outlives the team:

- **#311** A member removed from `.cafe` by a sync loses its record; written back, it is a "new member",
  and new members are not started (v4-31 D2). Only `team start` brings it back, and nothing says so.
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
{ version: 2, rosterRootId, rosterDir, committedHash, spec,
  members: { <name>: { launchHash } },        // `wanted`/`restartWanted` removed
  stopped?: string[],                          // names a person stopped (team stop)
  held?: string[],                             // names a safety stop holds until a committed sync
  pendingSpec?, intent? }                      // unchanged (interrupted-sync machinery)
```

- **`stopped`** changes only by a person: `cafe team stop [members]` adds (all headless members of the
  synced spec when no names are given); `cafe team start` removes every name it selects. A name stays in
  `stopped` while absent from the file, so "stop w2, drop w2, add it back" keeps w2 stopped (#311
  criterion 2, ledger r87 probe). `team remove` deletes the record.
- **`held`** means "the file could not be trusted; do not bring these back until a committed sync". It
  is written by every safety path, in the same write that records their intent: the `revoked` set of a
  sync (path/access/removal revocations), the `validateCommit` failure path, `stopUnsafeTeamWorkers`, and
  an interrupted stop recovered with no pending spec. `stopUnsafeTeamWorkers` also holds a member a
  terminal currently holds when it quarantines the roster. Only a committed sync clears `held`;
  `team start` of a held member is refused ("held after a safety stop; run `cafe team sync --dir X`
  first"). A restart does not clear it.
- **Nothing else persists a stop.** A sync that removes a member, restarts it, or finds it `blocked`
  leaves no trace: after the commit a `blocked` member whose new spec passes preflight is started, or it
  lands in `notStarted` with the reason. The next sync/restore recomputes.

### 2.2 One function decides who runs

`desiredMembers(state, holds)` = headless members of `state.spec` − `stopped` − `held` − members a
terminal holds (2.6). Every reader uses it: sync, restore, `team start`, status, the `--dry-run` plan,
doctor, `/api/team-rosters`.

- **Sync** commits the file as `spec`, recomputes `launchHash`, clears `held`, keeps `stopped`, then
  stops workers not desired (not in the file, safety revocations as today), restarts desired workers whose
  launch settings changed, and **starts every desired member without a worker**, one by one. A member
  that cannot start lands in `notStarted` with the reason; nothing throws past the commit (v4-31 kept).
  This replaces D2: **a member added to the file starts on the sync that adds it.** A roster synced for
  the first time starts all its headless members (minus `stopped`).
- **Restore** (daemon start) starts the desired members of every synced roster from its spec (v4-31 D1
  kept: never from the file; owner check against the synced spec; drift only logged). The daemon starts
  listening before `restore()` runs, so registrations are gated (2.6): a team registration is refused
  retryably until the supervisor is attached, and restore asks the daemon for live holds immediately
  before each start. Backfill after a terminal closes uses the restore path (synced spec, drift allowed,
  respects `intent`, relocation, tombstone, `held`, `stopped`), retried when a retiring writer still
  blocks the start.
- **`team start`** (no sync): refuses in drift as today (409). Otherwise the CLI sends **every selected
  name** (all headless members when none are given); the daemon removes them from `stopped` and starts the
  selected ones that are desired and have no worker (`--force` never overrides a terminal hold). On a
  roster with no sync state, a start of named members records the whole file (v4-31) and puts the
  **unselected** headless members in `stopped`.
- **Crash restarts** inside the supervisor are unchanged (backoff, give-up as `failed`). A `failed`
  worker counts as present for sync, as today; `team start` retries it.
- **Sync, start, stop, remove, takeover and backfill are serialized per roster directory** (one async
  queue keyed by realpath), so a sync's await points cannot be interleaved with a remove or a takeover.

### 2.3 Migration

A state without `version: 2` is migrated on first read, before anything starts: every headless member
of `spec` or an interrupted `pendingSpec` with `restartWanted === true` goes to `held`; every other headless member whose record is missing
or whose `wanted !== true` goes to `stopped`; `wanted`/`restartWanted` are dropped; the state is written
back as version 2. Owner-approved: nothing that is stopped today starts after the upgrade. `doctor`'s
`team roster` check names a matching roster's stopped members ("stopped: dev2 — `cafe team start dev2`
brings it back") so a member stuck by the old rule is visible.

### 2.4 Lifecycle of a record (#305, #315, #317)

- **`team remove`** (local Host) runs under the roster lock: refuse (409) while a **TUI** member is
  online ("team T has terminal member(s) open: orch, dev; close those terminals first"), then tombstone,
  end the headless members' in-flight Orders (2.6), stop their workers (registered or still starting),
  wait for the process groups, and delete the sync records whose spec name+channel match (pins are
  released first, so match by spec, not by pin). If a group stays alive, keep the record and answer
  `revocation_pending`; the reply otherwise says `stopped N worker(s)`. While removal drains, the same
  team and channel cannot publish from a different directory.
- **`team prune`** also deletes the sync records of a purged team.
- **Daemon start** archives a sync record whose team has a tombstone. With an intact `teams.json`, it
  also archives a record with neither a published team nor an owner pin, unless an interrupted sync
  still needs recovery. A past prune could leave its record behind even while the old directory exists.
  Before the legacy `baristas.json` restore loop, matching team entries are removed from that file as
  well. The archived record is retained in `team-sync.dropped.json`. A published team with a missing
  directory is kept (it may be a mount that comes back).
- **`team prune`'s open-Thread check** is an indexed existence query (implemented, §5).

### 2.5 Stopping by name (#306)

- `cafe team stop` validates **all** positional names before stopping any: a name that is not a member
  of the roster found from cwd is refused (exit 1): "dev9 is not a member of team T (members: …)". With
  no roster found and no `--dir`, a single name equal to a team on this Host stops that whole team (its
  synced roster directory; several channels → refuse and name them), printing "stopping team T (roster
  <dir>)". With another roster in cwd, the refusal adds the team-name hint with `--dir`. No roster, no
  `--dir` and no names is an error, never "stopped 0" with exit 0.
- The daemon refuses `DELETE /api/baristas?team=1&member=X` (404) when X is neither in the synced spec nor
  an existing worker. Other clients get the same answer.

### 2.6 A terminal takes a headless member over

- **Accepted** when the TUI registers as member M of a published team, M is declared headless, its
  directory is M's validated member directory (realpath), its roster settings match (`memberLaunchHash`
  of the **synced spec**, computed for headless members too, at check time — not from a launch entry
  written at publish), and the peer is loopback and did not inherit `CAFE_HEADLESS=1`. Messages stay
  separate: wrong directory → "open this member's terminal in <dir>"; older extension (no hash) → the
  existing "this terminal runs an older cafe extension" advice; file/synced mismatch → say that the
  running team differs from the file and `team sync` applies it.
- **Claim first.** The daemon records a claim keyed by roster directory and member before stopping
  anything. The claim prevents sync, start and handback from spawning a worker during takeover. The
  daemon ends the worker's in-flight Orders, stops it (including one still starting or backing off),
  and waits for the process group to exit before admitting the terminal. A failed stop attempt returns
  `team_handover`; all runtimes using `CafeClient.connect` retry that transition for up to 30 seconds.
- **Held while the terminal is registered.** A disconnected or abandoned claim starts its reconnect
  window. A saved, non-authoritative hint gives an open terminal the same window after a daemon restart.
  Failed initial handover cleanup checks again if the background group is still stopping.
- **Hand back** when the terminal disconnects and stays gone for one reconnect window (15 s, above the
  client's 5 s loopback backoff), cancelled if it re-registers; nothing when the daemon is stopping. M
  returns headless with its roster access, through the restore path of 2.2.
- **Orders ended by a takeover or a remove**: before signalling the worker the daemon enumerates M's
  delivered/assigned, unclosed Orders **from the store** (including other Hosts' Orders), and declines
  them through the same path as an agent decline (assignment id, `clearActiveOrder`), so a later event
  from the worker is ignored and its durable queue row reads inactive. `unavailable: true`,
  `started: true` for acked Orders (owner decision, errs safe), omitted for unacked ones, reason "the
  member was taken over at its terminal" / "the team was removed". The ack is a conservative marker:
  callers should check for changes before retrying.
- **The terminal is a different Agent**: it cannot report for the worker's closed delegated Orders; the
  playbook says so. `teamContextFor` and the playbook treat a held member as host-managed by a terminal,
  not headless. The member's committed write scope stays reserved while the terminal holds it; a
  read-only member's terminal gets no overlap check (shown in the TUI access notice, unchanged).
- A member declared `mode: tui` is never started headless (owner: no backfill).

### 2.7 What people see

- **`team status`** / `/api/team-rosters` report `{ desired: string[], stopped: string[], held: string[],
  run: { <name>: "running" | "starting" | "stopped" | "held" | "terminal" | "failed" } }` plus the
  existing fields (`wanted` is replaced by `desired`; every reader moves with it). `team status --json`
  keeps its `roster[]` shape and adds `run` per member. Reconciliation reports launch errors in
  `notStarted`, and the worker supervisor reports probe and process errors. The Web receives a run
  state without error text or absolute paths.
  Plain words: "stopped by you — `cafe team start <m>` brings it back"; "in a terminal now — returns to
  the background when that terminal closes"; "held after a safety stop — `cafe team sync` brings it back";
  "should be running, not running — <reason>". TUI members: "offline — open its terminal" unchanged.
- **Web Teams drawer**: the same states from `/api/teams[].roster[].run` (local teams, no paths).
- **`team sync`**: help "apply the .cafe roster: start, restart and stop member processes so the running
  team matches the file (members you stopped stay stopped)". `--dry-run` asks the daemon for the plan
  (`POST /api/baristas` sync with `dryRun: true`): would stop / would restart (settings changed) / would
  start / stays stopped (you stopped it). Invalid paths and write-scope conflicts are errors in the
  preview. **No side effect on either side**
  (no quarantine, no safety stop, no publish, no legacy retry; an old daemon's refusal is printed).
  The access notice lists only members that will run.
- **Drift (#307, implemented)**: fields computed from disk are compared on neither side; if the specs
  still differ with no named field, the drift says "other settings changed in the file".
- **`cafe doctor` identity (#302, implemented)**: the same discovery as `team status` (copy → root with
  a note, `next:` naming the root). `team roster` checks use `ok` for a matching roster with stopped
  members (never a warn).

## 3. Not changed

- v4-31 D1/D3/D4 and the r57 owner decisions (start refuses in drift; unreadable running roster shown;
  worktree copies refuse for sync/start/stop; zh field names).
- Interrupted-sync `intent`/`pendingSpec` recovery and relocation machinery, except that
  `completeTeamRelocation` moves the whole state (`stopped`, `held`, `spec`, `members`) to `toPath`.
- Safety revocations in sync (path, access narrowing) and write-scope reservations.
- Plain Baristas in `baristas.json`.

## 4. Tests

- Migration: an unstarted member and a `restartWanted` member start nothing.
- Sync: a member added to the file starts on the sync that adds it; person stop → omit → re-add → still
  stopped; first sync starts all; sync after a safety revocation (preflight failed) restarts nothing
  until a good sync; `notStarted` for a blocked member.
- Restore: desired only; a record of a removed/purged team dropped, with its `baristas.json` entries and
  a `team-sync.dropped.json` line; `held` survives a restart; a terminal-held member is not started.
- Remove: stops a worker that has not registered yet; refuses only for online TUI members; deletes the
  records; prune deletes leftovers; concurrent with a sync (serialized, no revival).
- Prune open-Thread check beyond the newest 200 (implemented test).
- Stop by name: unknown member → exit 1 (nothing stopped); team name with no roster in cwd → stops the
  team; several channels → refused; no roster/names → error; daemon 404.
- Takeover: TUI for a headless member claims, ends its acked Order unavailable/started, waits for the
  group, then registers; a sync during the handover starts nothing; the worker returns after the
  disconnect window; a reconnect inside the window starts no worker and keeps the terminal; takeover of
  an Order from another Host; acked-but-queued Order is not replayed after backfill; takeover right after
  the upgrade without a re-sync; codex and claude terminals wait in `CafeClient.connect`; a TUI in the
  wrong dir is refused as today; a `mode: tui` member never gets a worker; a worker with
  `CAFE_HEADLESS=1` cannot take over.
- `team start` with every selected name clears `stopped` for online members too.
- Sync `--dry-run` on a valid and on an invalid file: lists the plan, changes nothing.
- Relocate keeps `stopped`; a path revoke is not "stopped by you".
- Doctor: matching roster with a stopped member is `ok` and names it; worktree copy uses the root.
- Regressions: v4-31 suites, team-sync-recovery, team-relocate, #184, #288, #282, plain Barista restore.

## 5. Implemented on this branch already (verify against this spec)

- #317: `Store.hasOpenThreadIn(channel)` (indexed existence query) is what `pruneTeams` asks.
- #307: `team-drift.ts` compares `comparable()` specs (no `gitTree`, members by name) and adds an
  "other settings" line instead of an empty difference; `tests/v4-31-running-roster.test.ts`.
- #302 (doctor): the identity check redirects a worktree copy to the synced root and names the root in
  `next:`; `tests/v4-31-cli.test.ts` "worktree".