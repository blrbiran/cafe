# v4-27: a member in its own git worktree under the team directory can write by default (r53, #288)

Status: **rev.2** (2026-12-02). An independent review approved rev.1 with changes, folded in below:
the blocker was that the daemon reads `.cafe` itself (`server.ts` sync/start) before `publishRoster`,
so marking only in `publishRoster` would launch a member read-only while the published roster said
write; the fact is now computed where every reader parses the file. No Web UI change, so the prototype rule does not
apply. Owner direction (2026-12-02): "make the default what users want; no switch that keeps the problem".

## 1. What breaks after r52

- r52 (#288) taught the supervisor that a nested directory with its own `.git` is a separate write scope
  (`writeScopesOverlap` → `separateGitTree`). A writer at `worktrees/dev2` under a TUI front door at `.`
  now **starts**.
- But the **default** access stayed lexical (`memberAccess`, §4 round 52): a working member whose `dir`
  is nested in a terminal's or another writer's `dir` defaults to read-only "shared". So the natural
  layout — `<roster>/worktrees/<member>` as a git worktree — still gives a developer read-only, and
  `team sync` tells the person to add `access: write`. That is a switch that keeps the problem: every
  team with this layout must learn it.
- Why r52 kept it lexical: `memberAccess` runs in many places (CLI playbook, `team status`, daemon
  playbook, replicated roster on other Hosts, Web), and only the roster's own Host can see the disk.
  Views must never disagree.

## 2. Facts checked (no model calls)

- `memberAccess` callers: `cli/main.ts` (team context/status), `cli/team-roster.ts` (default notice,
  gitlink warnings, observer lint), `daemon/daemon.ts` (`effectiveAccessEntry` for the published and
  replicated roster entry; supervisor-start filter), `daemon/team-paths.ts` (`effectiveMemberAccess`
  for launch). The launch hash uses `declaredMemberAccess` (`access ?? read-only`), not the default.
- The roster is read from disk on its own Host in two places: the CLI (`team start/sync/status/context`)
  and the daemon (`publishRoster`, from the CLI's request or a reload). Other Hosts and the Web only see
  the published record.

## 3. Proposal

1. **A disk fact on the roster member, computed where every reader parses the file.** `TeamMember`
   gains `gitTree?: true`: "this member's own `dir`, normalised, is not the roster root and has a `.git`
   entry" (file or directory: a worktree or a repository). `validateTeam` (`protocol/src/cafeFile.ts`),
   which every disk reader already goes through (CLI `rosterAt`, daemon `server.ts` sync/start,
   `loadTeamMember`, the pi extension), sets it with `existsSync(join(dirname(path), dir, ".git"))`
   and deletes any value written by hand, so a hand-written `gitTree` never survives. The daemon never
   runs git. Because the field is in the zod schema it survives `TeamLaunchSpec`, the stored and
   replicated `TeamRecord`, and saved sync state; the `sameJson` "roster changed during sync" guard
   compares two parses of the same file, so it stays equal.
2. **`memberAccess` uses it.** Two members do not share a directory when their **normalised** `dir`s
   (`rosterDirSegments`) differ and the deeper one has `gitTree` (so `worktrees/dev2` and
   `./worktrees/dev2/` are the same directory, and `sub/..` is the root). Same and ancestor/descendant directories without a `.git` at the deeper
   one stay "shared" (read-only by default) as today.
   - This is narrower than the supervisor's `separateGitTree` (which also accepts a `.git` in an
     intermediate directory), so a default never grants what the start check would refuse — v4-24's
     "a default never conflicts" still holds.
3. **Notices.** These members are listed with the other default writers. The r52 "ownTree" notice is
   left only for a `.git` in a directory between the two (see §4). The gitlink warning (outer repo does
   not ignore the worktree) stays.
4. **Upgrade.** The roster's content hash changes once (the new fact), so the first `sync` after the
   upgrade republishes and may restart a member from read-only to write — intended. Identical
   republishes stay no-ops; the launch hash does not include the fact. A roster that relied on the read-only default for a nested worktree member now gets
   write for it. `team start/sync` already says once which members got write by default
   ("Can run commands and change files (default for a working member): …"); this is that notice, no new
   one. A person who wants read-only writes `access: read-only` (explicit always wins).
5. **Handoff §4.** The round-52 #288 rule changes from "default access stays lexical … needs explicit
   `access: write`" to "default access treats a member whose own dir has `.git` (computed on the roster's
   Host, carried in the published roster) as a directory of its own".

## 4. Not covered

- **Mixed versions.** An older Host parses the roster without `gitTree` and computes the lexical
  default: its view errs toward read-only, never toward write. The supervisor on the roster's own Host
  decides the launch.
- The r52 "ownTree" notice remains only for the intermediate-`.git` case, reworded ("set
  `access: write` on <member> if <dir> is its own repository").

- A `.git` created or removed after publish is seen at the next `team sync/start` or daemon reload, like
  every other roster fact.
- Intermediate `.git` (`worktrees/` itself a repository) keeps the lexical default; the supervisor still
  accepts an explicit `access: write` there.

## 5. Acceptance (no paid model calls)

1. Roster: TUI `orch` at `.`, headless `dev2` at `worktrees/dev2` with a `.git` file → `memberAccess`
   gives `write` (`own-directory`) in the CLI (`team context dev2`, `team status`) and in the daemon's
   published roster (`/api/teams` entry `access: write`), and the member starts.
2. Same roster with `worktrees/dev2` a plain directory → read-only `shared` as today.
3. `gitTree: true` written by hand in `.cafe` on a plain directory → ignored (still read-only). Two
   members whose dirs differ only in spelling (`worktrees/dev2` vs `./worktrees/dev2/`), and a
   `sub/..` dir with a `.git` → still shared (read-only by default).
4. A replicated roster on a child Host shows the same access as on the roster's Host.
5. Regression: tests for v4-24 defaults, #288 supervisor overlap, the gitlink warning and the launch hash.
