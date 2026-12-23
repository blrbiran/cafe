# v4-31: The running team changes only on `cafe team sync` (r57: #298, #301, #302)

Status: **rev.2** (2026-12-03). rev.1 was reviewed independently ("approve with changes"); folded in:
`team remove` clears the sync record (or the removed team came back); `team start` refuses while the file
differs (it used to publish and merge the file); restore checks the owner against the synced spec, while
the interrupted-sync paths keep the strict file check; a missing file is said as such; discovery redirects
only a likely copy (same team, a git boundary between) and refuses for commands that change things;
status finds its team by roster directory; the new API is loopback only; extra starts after a sync never
throw past the commit; one restore source per roster. Owner decision r57 (D1–D4 approved): "Only `cafe team sync` applies a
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
  `rosterDir` points at the worktree. (`team status`, `sync` and `start` search upward; `team context`
  and `team stop` default `--dir` to the current directory and read the copy there.)

**Implementation notes (branch review, r57).** A person's `team start` records the whole file roster as
the running team (only the started members become wanted), so starting members one at a time on a roster
never synced is not drift. Restore and sync start members one by one; nothing throws past a committed
sync. Without `--dir`, a running team's root at or above the current directory wins over a file further
up when its own `.cafe` is missing or unreadable (status then shows the running team and why the file
cannot be used). A refused copy in `team sync` never triggers the invalid-roster safety stop
(Round 186 removed that stop: an invalid file changes nothing).
`/api/teams[].rosterFile` is computed per request, not in `teams()`.

## 2. Rule

1. **The running team is the last sync.** `team-sync.json` (`spec` + `members[].wanted`) is the record of
   what should run. Only `cafe team sync`, `cafe team start` (of members the record already agrees on),
   `cafe team stop` and `cafe team remove` change it.
2. **A restart restores the last sync.** The ordinary restore path no longer skips a team because the
   file differs. It checks the roster owner against the **synced** spec's name and channel (not the
   file), reserves write scopes from it (as today) and starts its `wanted` headless members. When the
   file differs, is missing or cannot be read it logs one line naming the differences, narrowings first:
   "<rosterDir>: the .cafe file differs from the running team (mon runs with write, the file says
   read-only; dev2 is not in the file); restored the members from the last sync; run `cafe team sync
   --dir <dir>` to apply the file". **Interrupted syncs keep the strict check:** the `intent` paths
   (`pendingSpec`, `committing`) still require the file to match what was being applied, so a sync
   interrupted and then reverted on disk is not finished. Relocated rosters keep today's handling.
   A roster whose team is tombstoned (removed) is never restored.
3. **One restore source per roster.** A roster with a `team-sync.json` entry is restored only from it
   (its `wanted` members), whatever `baristas.json` says (including `[]`). `baristas.json` keeps plain
   Baristas and team entries written before team-sync existed. A roster directory that no longer exists
   is skipped with a log line, as today.
4. **`team remove` clears the record.** Removing a team sets `wanted: false` for every member of the
   sync states of its roster directories (the directories its pins named), so nothing restarts it.
5. **`team start` refuses while the file differs.** A non-sync `team start` (all or named members, and the
   single-member start) of a roster that has a sync state whose spec differs from the file is refused:
   "the .cafe file differs from the running team (…); run `cafe team sync --dir <dir>` to apply it, then
   start". It no longer publishes the file or merges it into the record in that state. With no sync state
   or a matching file it behaves as today.
6. **`team sync` starts wanted members that are not running.** After commit, each headless member with
   `wanted: true` that is not blocked and has no worker is started one by one; a member that cannot start
   is listed in `notStarted` with the reason, and nothing throws past the commit. New members and members
   stopped with `cafe team stop` stay stopped, as today. A worker that gave up (`failed`) still counts as
   present (`team start` retries it, as today). The result lists `started`/`notStarted` and the CLI
   prints them, together with `stopped`/`restarted` ("stopped dev2 (not in the file)").
7. **The daemon reports drift; the CLI never merges.** New **loopback-only** API `GET /api/team-rosters`
   returns this Host's synced rosters: `{ rosterDir (realpath), team, channel, members (the synced spec
   members), wanted: string[], file: { state: "matches" | "differs" | "missing" | "unreadable", error?,
   onlyInFile[], onlyRunning[], changed: [{ member, fields: [{ field, running, file }] }], team?: [{
   field, running, file }] } }`. Field values are short scalars (access as effective access, bin, agent,
   mode, dir, model, observer, duty); a description change is named, not quoted.
8. **`team status` shows the running team.** It finds its roster by directory (realpath) in
   `/api/team-rosters` and the published record by the synced spec's name and channel. Every member field
   (access, bin, description) comes from the synced spec, never from the file. When the file does not
   match, the output says so under the heading, per member:
   ```
   the .cafe file differs from the running team (a daemon restart keeps the running team; `cafe team sync --dir X` applies the file):
     dev2: running, not in the file (sync would stop it)
     mon: access write → read-only in the file; bin pi → omp in the file
   ```
   ("the .cafe file is missing" / "cannot be read: <error>" likewise). `--json` adds `rosterDrift`. The
   heading no longer says "authoritative .cafe roster" (internal wording). A roster never synced on this
   Host keeps today's view (read from the file) with no drift block. `team context` uses the synced spec
   the same way.
9. **`team sync` says what it will stop first.** Before posting, the CLI prints the drift's members that
   the sync would stop ("this sync stops dev2: not in the file"); after it, the result's own lists (rule
   6) are printed, so a file changed in between is still reported truthfully. No prompt, no flag.
10. **`cafe doctor`** adds a `team roster` check per synced local roster: warn with the one-line summary
    and the sync command when the file differs, is missing or cannot be read; ok otherwise.
11. **Discovery redirects only a likely copy (#302).** Without `--dir`, every team command (`status`,
    `context`, `sync`, `start`, `stop`) searches upward for the nearest `.cafe` (`context` and `stop` lose
    their `cwd` default so an explicit `--dir` is detectable). It then asks the daemon for synced roster
    roots (best effort; a daemon that is down gives the nearest file, as today). The nearest file is a
    **copy** when all hold, compared by realpath: its directory is not itself a synced root; it lies
    strictly inside a synced root R; it names the same team and channel as R's synced spec (or cannot be
    read); and a `.git` entry exists in some directory from it up to, not including, R (a git worktree or
    clone inside the roster). For `status` and `context` the CLI uses R and says once on stderr "note:
    <copy>/.cafe is a copy (for example a git worktree); using the team roster at R". For `sync`, `start`
    and `stop` it refuses: "<copy>/.cafe looks like a copy of the team roster at R; pass --dir R (or
    --dir <copy> if this really is a separate roster)". A nested real team (different name, or its own
    synced root) is never redirected. An explicit `--dir` is always used as given.

## 3. Not changed

- `team sync` still applies the file: a member missing from the file is stopped, an access narrowing
  stops/restarts, a removed member is tombstoned. Only the messages around it are new.
- Members' own `TeamContext.self.rosterDir` (from the daemon) was already the root; unchanged.
- TUI members are never started by the daemon.
- `/api/teams` and its `contentHash`/`revision` are unchanged; no write on `team status`.
- **Accepted trade-off (owner, r57):** a narrowing or removal written to `.cafe` but not yet synced no
  longer stops a team on restart (round 48's fail-closed skip); the old running team comes back and the
  log, `team status` and `doctor` say what differs. Recorded in handoff §4.

## 4. Tests

- Supervisor (fake pi): the #298 sequence (start → edit `.cafe` → restore → sync → restore) keeps the
  headless member running at every step.
- Restore with a differing / missing / unreadable file starts the last-synced members and logs the drift
  line; an interrupted sync (`pendingSpec`) with a reverted file is still not finished; a removed team is
  not restored.
- Sync starts a wanted-but-not-running member; does not start a new member or one stopped by `team stop`;
  a member that cannot start lands in `notStarted` without failing the sync.
- `team start` refuses in drift; starts as today with a matching file.
- `/api/team-rosters`: matches / only running / only in file / access+bin changed / missing; refused off
  loopback.
- CLI `team status --dir` in drift: per-member lines, no "authoritative", access from the synced spec;
  `--json` `rosterDrift`. In sync: unchanged apart from the heading.
- Discovery: a git worktree copy under a synced root → status/context use the root with the note,
  sync/start/stop refuse; a nested different team is not redirected; no daemon → nearest file; `--dir`
  wins.
- Doctor warns on drift and on a missing file.
- Regressions: team-sync-recovery, team-relocate, #184 removed member stopped by sync, #288 worktree
  writer, #282 access restart, plain Barista persistence.
