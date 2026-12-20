# Remembered agents: `cafe barista stop` pauses, it does not forget (#461, #458)

Round 167. Status: rev.2 after one independent review (no CRITICAL; 8 IMPORTANT, all taken — see §7).
§7 overrides §2–§4 where they differ.

## 1. Problem

A person starts an agent with `cafe barista start --agent codex [--write] [--model m]`, later runs
`cafe barista stop`, and later `cafe barista start` again without flags. Today the second start runs
**pi** (the CLI default), read-only, with no model: the configuration is gone.

Why: `Supervisor.save()` rebuilds `barista_specs` from the live workers only, and `stop()` removes the
workers before `save()`. `barista_specs` means "what runs now" (restored at daemon start); nothing
means "how this directory's agent is configured".

Consequences seen by testers (#461, #458):
- Codex users silently get pi (or a pi start failure) after a stop/start.
- Every hint has to guess: `cafe agents` says "start it with the runtime it used: … --agent codex (or
  --agent claude, pi, omp)", which is a claim the code cannot back.
- `cafe ask` in a directory whose `.cafe` exists still says `cafe init --yes`, which fails there.

Team members do not have this problem: their runtime/access live in the roster `.cafe`, and a member
a person stopped is recorded (`team_sync.stopped`, v4-32 desired roster). Plain agents are the odd one
out.

## 2. Model (what it would have been from the start)

An agent directory has a **configuration** (runtime, access, model, TUI) that outlives its process,
like a service unit outlives `systemctl stop`. Two separate facts:

- `barista_specs` (exists): what runs now; restored when the daemon starts. Unchanged meaning.
- `barista_last` (new state map, key = canonical directory): the last configuration a **person**
  started there. Written on every person-initiated plain start; never deleted by `stop`.

"Stopped" is derived, never stored: a `barista_last` entry whose directory has no plain worker.

Why a separate map instead of a `stopped` flag inside `barista_specs`: an older daemon restores every
`barista_specs` entry and ignores unknown fields, so after a rollback a person-stopped agent would be
started again. A separate map is invisible to older releases (no writer floor needed), and the two
facts never have to be moved between tables transactionally.

## 3. Behaviour

### 3.1 Start

`POST /api/baristas` (plain start, no `member`/`members`/`team`):

- **No runtime field** (`agent`, `access`, `model`, `tui`, `thread` all absent): resume. The daemon
  takes `barista_last[dir]` if present, else the plain default (pi, read-only) as today.
- **Any runtime field present**: a fresh configuration, exactly what was given (today's behaviour).
  One sentence for docs: *"`cafe barista start` with no options starts it as last time; any option
  means start it exactly like this."*
- The resolved spec then goes through the **same validation** as an explicit one (one path): a
  remembered `workspace-write` from a non-loopback caller is refused with `operator_required` exactly
  like an explicit one; `model` only with codex/claude; `tui` only with codex.
- After a successful `sup.start`, `barista_last[dir]` = the resolved configuration
  (`{agent?|bin?, access?, model?, tui?}`; never `thread`, `session`, `team`, `args`). The response
  gains `resumed: true` when the configuration came from memory, so the CLI can say so.
- Not written by: daemon-start restore (`start(spec, false)`), Codex session joins (`spec.session`),
  team workers. They are not a person choosing a configuration.
- `thread` is not remembered: a Codex TUI thread is tied to a live session. A remembered `tui: true`
  resumes by attaching to the session in that directory (the existing single-idle-session rule); with
  several sessions it fails with the existing "pass --thread" message.

Failed start: if the worker fails to come up, the CLI deletes it (existing #82 path). The memory is
**kept** (the configuration was chosen by the person; the failure is usually the runtime, e.g. not
logged in). A different choice is made by passing options.

### 3.2 Stop

`DELETE /api/baristas?dir=` unchanged; `barista_last` is untouched. Output gains nothing.

### 3.3 Listing stopped agents

`GET /api/baristas?stopped=1` returns `StoppedAgent[]`:
`{ dir, name?, agent, access, model?, tui? }` for every `barista_last` entry with no plain worker in
`dir`. `name` is read from the directory's `.cafe` at request time (absent if unreadable).
Entries whose directory or `.cafe` no longer exists are **deleted** on this read (lazy pruning; no
`forget` command). The plain `GET /api/baristas` shape is unchanged, so an older CLI's
"coming up / failed" logic is not confused by stopped entries.

Size: one row per directory a person ever started an agent in (handful to dozens). Reads are an
indexed full scan of that map plus one small file read per stopped entry; only on `barista list`,
`agents` with nobody online, and failed asks. No hot path.

### 3.4 Surfaces

- `cafe barista start` (CLI): stops inventing `pi`. It prints the runtime the daemon actually started
  (`WorkerInfo.agent`), plus `(as last time)` when `resumed`; with remembered write access it says
  `(may edit files, as last time)`. The CLI still rejects `--model`/`--tui` without `--agent`
  (they would form a fresh pi configuration, which cannot take them).
- `cafe barista list`: after running workers, one line per stopped agent:
  `stopped  codex  project-agent  /path  (cafe barista start --dir /path)`. With no workers and no
  stopped agents, today's text.
- **One next-step function** (`startAgentNext(target?)`, CLI) used by `cafe agents` (nobody online)
  and `cafe ask` (`no_online_barista`, `unknown_team`, also `--json` `next`). Order:
  1. a stopped agent whose `.cafe` name equals the asked name (`--to name` / `name#n` / address
     before `@`), or, with no target, the stopped agent of the current directory (searching up for
     `.cafe` like `findCafeFile`): `start <name> again: cafe barista start[ --dir <dir>]` (no
     `--agent`; it resumes).
  2. the current directory's `.cafe` (searching up):
     - a team roster: `start the team: cafe team start[ --dir <roster>]`;
     - a barista identity never started here: `start <name>, this directory's agent: cafe barista
       start --agent codex (or claude, pi, omp)` (no "the runtime it used");
     - a customer identity: `this directory asks as <name>; agents run elsewhere: cafe agents lists
       who is online`.
  3. otherwise the protocol's `START_AGENT_NEXT` (unchanged).
  Nothing with an existing `.cafe` ever suggests `cafe init --yes`.
- The protocol's generic `unknown_team` next drops "the runtime it used": `` `cafe agents` lists who
  is online now; an agent you stopped comes back with `cafe barista start` in its directory, then
  ask again with --to <name> `` (true once this lands; older daemons may still start pi, which is the
  plain default they always had).
- "Did you mean" for a near-miss name keeps priority (decided in `explicitDecision`, unchanged); the
  hub-down wording is unchanged.

## 4. Storage

`barista_last` is added to `STATE_MAPS`. Existing Homes never rerun `stateSchema()` (the ladder ends
at 12), so the map must be created on demand. This is the fourth table with this need
(`task_stops`, `withdrawn_orders`, `withdrawal_outbox`, `owner_links` each hand-code
`CREATE TABLE IF NOT EXISTS` / `hasTable` guards). Fix it once in `DaemonState`:

- `map()` / `get()` on a map whose table does not exist return empty / `undefined` (SQLite error
  "no such table" caught for that statement only; no extra query on the normal path).
- `put()` / `replaceMap()` create the map's table first if needed (`CREATE TABLE IF NOT EXISTS`,
  remembered per process so it runs once), inside the caller's `durably` transaction.
- `delete()` on a missing table is a no-op.

Fenced tables keep their explicit `fencedTable()` (it also raises `user_version`); their `hasTable`
read guards and `owner_links`' `exists` flag become redundant and are removed (one rule: a missing
map reads as empty). No schema version change, no writer floor: an older release ignores
`state_barista_last`; on rollback, stopped agents just lose their memory (today's behaviour).

## 5. Tests

- Supervisor/API: codex+write start → stop → start without options resumes codex+write and the
  response says `resumed`; explicit `--agent pi` replaces the memory; restore at daemon start does not
  write memory; a joined Codex session does not; memory survives a daemon restart; a remembered write
  configuration from a non-loopback caller is refused.
- Old Home: drop `state_barista_last` (and a fenced table) from an existing DB, open, read empty,
  start writes it (the Round 150 trap).
- Stopped list: shows the stopped one, not the running one, prunes a deleted directory.
- CLI next step: barista `.cafe` stopped (by name and by cwd), barista never started, team roster,
  customer, nothing; text and `--json` `next`; never `cafe init --yes` where a `.cafe` exists.

## 6. Not doing

- No `cafe barista forget`: deleting the directory prunes it; passing options replaces it.
- No change to the first-ever default (pi) or to team members / Codex session joins.
- No Web change (the Web does not start plain agents).

## 7. Rev.2 (independent review, all IMPORTANT taken)

1. **Key = realpath of the agent's `.cafe`** (the `cafeFileOf` rule Codex joins already use), not the
   start directory: a start from `proj/src` and a later `cafe barista start --dir proj` (as the hint
   says) find the same memory; symlinked paths too. The value keeps `dir` (where it last ran).
2. **One writer: `stop()`.** When a person stops a plain worker that is not a joined Codex session,
   its configuration is written to `barista_last` (overwriting). Nothing else writes it. This covers
   agents that were already running when Cafe was upgraded (they were never "started by a person" on
   the new release) and needs no start-path write, no restore-path rule and no `resumed` field. A
   failed start is deleted through the same `stop()`, so the choice is remembered; the failure message
   says that `--agent` changes it.
3. **No auto-create in `DaemonState.put()`** (it would bypass the fenced tables' writer floor and a
   per-process "created" flag goes stale after a rolled-back transaction). Instead the daemon's Store
   (`migrate: true`) runs `stateSchema()` (all `CREATE TABLE IF NOT EXISTS`) on every open, after the
   ladder. Fresh Homes already hold every map, fenced ones included, as empty tables with no floor, so
   an empty table without a floor is the existing state of every new Home. Fenced writes keep
   `fencedTable()`. Existing `hasTable` read guards stay (non-daemon openers may read before a daemon
   ever opened the Home); `barista_last` is read only by the daemon.
4. **Stopped list on its own route**, `GET /api/baristas/stopped`: an older daemon answers 404, which
   the CLI reads as "none", instead of returning running workers in the old `GET /api/baristas` shape.
5. **Pruning only on ENOENT** of the `.cafe` file; an unreadable or unparsable file keeps the entry
   (listed without a name).
6. **Option rule** (replaces §3.1's "any option = fresh"): *`--agent` defaults to the runtime this
   agent last ran with; with no options at all it starts exactly as last time.* So `--write` alone on
   a remembered codex is codex with write (never pi with write); `--model m` alone keeps codex. The
   daemon validates `model`/`tui` against the resolved runtime (one path); the CLI no longer rejects
   `--model`/`--tui` without `--agent`. The lookup and `sup.start` stay synchronous (no `await`
   between them).
7. **CLI prints what actually started**: `WorkerInfo.agent` and, new, `WorkerInfo.access`; no `pi`
   is invented. A resumed TUI configuration is checked by the existing `awaitBarista` failure path.
8. Rollback then re-upgrade: starts on the older release do not update the memory; the next stop on
   the new release does. Acceptable.
