# v4-31: The running team changes only on `cafe team sync` (r57: #298, #301, #302)

Status: **rev.1** (2026-12-03). Owner decision r57 (D1–D4 approved): "Only `cafe team sync` applies a
`.cafe` change; a daemon restart brings back the members that ran after the last sync and never changes
the team."

## 1. Problem

`.cafe` is often tracked by git. A checkout, a cleanup (`git checkout -- .`) or a worktree rewrites it
without anyone meaning to change the team. Today cafe treats the file on disk as the only truth in four
places, and each one turns that ordinary event into lost members or wrong information:

- **#298 / restart.** `restore()` skips the whole team when `.cafe` differs from the last sync
  (`rosterFileMatches`), logs "run cafe team sync", and starts nothing.
- **#298 / sync.** Following that advice, `syncTeam()` restarts only members whose launch config changed;
  a `wanted` member with no process is left stopped. Its final `save()` rebuilds `baristas.json` from the
  live workers, so with none running it writes `[]`, and the next restart has nothing to restore.
  `team-sync.json` still says `wanted: true`; nothing reads it there.
- **#301 / status.** `cafe team status --dir` lists the running roster (`/api/teams`) but takes each
  member's access and description from the file on disk. When the two differ it says nothing, shows the
  wrong access ("read-only" for a member running with write), and the heading still says
  "authoritative .cafe roster". A `team sync` in that state stops members the person never meant to remove.
- **#302 / discovery.** Without `--dir`, the CLI uses the nearest `.cafe` upward. Inside a git worktree
  that is the worktree's own stale copy, so `team status`/`team context` describe an old team and
  `rosterDir` points at the worktree.

## 2. Rule

1. **The running team is the last sync.** `team-sync.json` (`spec` + `members[].wanted`) is the record of
   what should run. Only `cafe team sync` / `cafe team start` / `cafe team stop` change it (as today).
2. **A restart restores the last sync.** `restore()` no longer skips a team because the file differs.
   It starts the `wanted` headless members of `state.spec` (still checking the roster owner and write
   scopes) and logs one line when the file differs: "<rosterDir>: the .cafe file differs from the running
   team (<summary>); restored the members from the last sync; run `cafe team sync --dir <dir>` to apply
   the file". A `.cafe` that cannot be read is the same case (restore, log "cannot be read").
   Fenced (`intent`) and relocated rosters keep today's handling.
3. **Restore does not need `baristas.json` for a synced team.** Every `team-sync.json` entry with a
   `wanted` headless member is restored even when `baristas.json` lacks its team (or is `[]`). A team
   entry in `baristas.json` without a sync state (written before team-sync existed) keeps today's path.
   `save()` also keeps a synced team's entry while it has `wanted` members, so the file is not misleading.
4. **`team sync` starts wanted members that are not running.** After commit, a headless member with
   `wanted: true` (not blocked, not new, not stopped by the person) and no worker is started. New members
   and members stopped with `cafe team stop` stay stopped, as today. `TeamSyncResult.started` lists them
   and the CLI prints "started: mon, dev2".
5. **The daemon reports drift; the CLI never merges.** New loopback/token API `GET /api/team-rosters`
   returns this Host's synced rosters: `{ rosterDir, team, channel, members (the synced spec members),
   wanted: string[], file: { readable, matches, onlyInFile[], onlyRunning[], changed: [{ member,
   fields: [{ field, running, file }] }] } }`. Field values are short scalars (access, bin, agent, mode,
   dir, model, observer, duty); description changes are named, not quoted.
6. **`team status` shows the running team.** With a synced local roster, every member field (access,
   bin, description) comes from the synced spec, never from the file. When `file.matches` is false the
   output says so under the heading, per member:
   ```
   the .cafe file differs from the running team (a daemon restart keeps the running team; `cafe team sync --dir X` applies the file):
     dev2: running, not in the file (sync would stop it)
     mon: access write → read-only in the file; bin pi → omp in the file
   ```
   `--json` adds `rosterDrift` (the `file` object). The heading no longer says
   "authoritative .cafe roster" (internal wording); a roster published but never synced on this Host
   keeps today's view (read from the file) with no drift block.
7. **`team sync` says what it will stop first.** Before posting, the CLI fetches the drift and prints
   "this sync stops dev2 (not in the file)" / "restarts mon (access changed)" when any; then applies as
   today (no prompt, no flag).
8. **`cafe doctor`** adds a `team roster` check per synced local roster: warn with the same one-line
   summary and the sync command when the file differs or cannot be read; ok otherwise.
9. **Discovery prefers the synced roster root (#302).** Without `--dir`, the CLI asks the daemon for the
   synced roster roots (best effort; a daemon that is down gives today's behaviour). If the nearest
   `.cafe` lies strictly inside a synced root, the root is used and stderr says once: "note: <nearest>/.cafe
   is a copy (for example a git worktree); using the team roster at <root>". This applies to every
   command that finds the roster from the current directory (`team status`, `team context`, `team sync`,
   `team start`, `team stop` without `--dir`). `team context`'s `rosterDir` is the root. An explicit
   `--dir` is always used as given.

## 3. Not changed

- `team sync` still applies the file: a member missing from the file is stopped, an access narrowing
  stops/restarts, a removed member is tombstoned. Only the warning before it is new.
- Members' own `TeamContext.self.rosterDir` (from the daemon) was already the root; unchanged.
- TUI members are never started by the daemon.
- `/api/teams` and its `contentHash`/`revision` are unchanged; no write on `team status`.

## 4. Tests

- Supervisor (fake pi): the #298 sequence (start → edit `.cafe` → restore → sync → restore) keeps the
  headless member running at every step; `baristas.json` is never `[]` while a member is wanted.
- Restore with a differing / unreadable file starts the last-synced members and logs the drift line.
- Sync starts a wanted-but-not-running member; does not start a new member or one stopped by `team stop`.
- `/api/team-rosters` drift fields for: member only in file, only running, access/bin changed, matching.
- CLI `team status --dir` in drift: per-member lines, no "authoritative", access from the synced spec;
  `--json` `rosterDrift`. In sync: output unchanged apart from the heading.
- Discovery from a git worktree under a synced root uses the root and prints the note; with no daemon or
  no synced root it uses the nearest file as today; `--dir` wins.
- Doctor warns on drift.
- Regressions: team-sync-recovery, team-relocate, #184 removed member stopped by sync, #288 worktree
  writer, #282 access restart, plain Barista persistence.
