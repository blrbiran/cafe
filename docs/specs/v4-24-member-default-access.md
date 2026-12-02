# v4-24 — A working team member can run commands by default; the playbook says what each member can do (r50)

Status: rev.3 (2026-12-02). Owner approved the direction in round 50 (ledger #282): "a headless member
that cannot run bash is useless". Independent reviews: rev.1 and rev.2 "approve with changes" (§6).
Amends v4-11 §access, the supervisor's "headless default read-only" and ADR-0005 for roster members.

## 1. What breaks

- **#282.** Every member's playbook says "check out the exact commit … and run its tests yourself"
  (r48, owner option b) and "when you say tests pass, paste the command and its raw output". A headless
  pi/omp member without `access:` is **read-only by default**, and read-only there means the tool
  allowlist `read,grep,find,ls` + `cafe_*`: **no bash at all**. It is told to do what it cannot.
- **Our own README** declares `dev1 (developer)` and `t1 (tester)` headless with no `access:` — both
  start read-only and can neither edit nor run a test. The default makes the example team useless.
- **Pre-existing bug:** the daemon renders the registration playbook with a `self` that drops
  `access` (`daemon.ts` `teamContextFor`), and `cafe team context` drops it too, so a `write` observer
  got the read-only observer text until a roster update re-rendered it.

## 2. Design

### 2.1 The default: a working member with a directory of its own can write

One pure function in `@cafe/protocol` (no `node:` imports; the Web bundles protocol):

```
memberAccess(member, roster): { access: "read-only" | "write" | "host-managed", why }
  mode tui                         → host-managed            why "terminal"
  access set                       → that value              why "explicit"
  observer: true                   → read-only               why "observer"
  front door (isOrchestratorDuty)  → read-only               why "front-door"
  its dir overlaps another member  → read-only               why "shared" (+ the other member's name)
     that is TUI, explicit write, or another working member without access
  otherwise                        → write                   why "own-directory"   (NEW: was read-only)
  (a member without `dir` counts as `dir: .`)
```

- "Overlap" is **lexical** on the roster-relative `dir` (normalized `.`/`..`/separators; same or
  nested). It is symmetric and order-independent: two working members at `dir: .` are both read-only.
  The real-path write-scope check (§2.3) still runs, so a symlink alias the lexical test misses is
  refused there, never silently allowed.
- Why the overlap clause: the existing scope rule refuses a managed writer that shares or nests in a
  terminal's or another writer's directory (a test pins "TUI front door at the root + a headless
  writer in `worktrees/dev` → overlap"). Without the clause the new default would make rosters that
  start today (`orch` TUI at `.`, members in `worktrees/*`; two members at `.`) fail to start or to
  publish after an upgrade. Inside its own roster a default never conflicts. Outside it (another
  roster's reservation, a `cafe barista start --write` worker, a writer still stopping, a symlink or
  case alias the lexical test misses) the real-path check can still refuse a default writer; that
  refusal ends with "… or set access: read-only on <member>" so the fix is one line. Not handled by
  a silent downgrade: effective access must be computable from the roster alone (playbook, status).
- Front door and observer are structural roster facts (v4-13 one orchestrator; `observer: true`), not
  duty names. Their playbooks already make them readers/coordinators.
- What `write` means is unchanged and stated in the docs: pi/omp start with their normal tools **as
  the person** (not confined to `dir`); codex/claude use the Bridge's `workspace-write` sandbox
  (confined to `dir`, never full access).
- **ADR-0005 amended for roster members only:** a codex/claude roster member that resolves to `write`
  gets `workspace-write`. `cafe barista start` outside a roster keeps read-only by default.
- `POST /api/baristas` team start keeps its policy (no loopback requirement): the roster file on this
  Host decides what runs, never the caller — exactly as an explicit `access: write` roster today.

### 2.2 Every call site uses the one function

`daemon/src/team-paths.ts` `effectiveMemberAccess(member, roster)` delegates to it (keeps its TUI
throw). Call sites: supervisor write-scope reservation (`prepareRosterWriteScopes`), `startTeam`
writers and launch spec (`access: member.access === "write" ? …` → the function), `syncTeam`
revocation and writer preflight, `stopUnsafeTeamWorkers`; daemon `restoreLocalRosterWriteScopes`
(`member.access === "write"`) and `rosterEntries`; CLI `team status`, `team context`, the start/sync
notice. Each call passes the member's full roster.

### 2.3 Transition: hashes stay stable, running members move to the new default once

- **Launch hash.** `launchHash` hashes the *declared* access normalized the old way
  (`tui → host-managed`, else `access ?? "read-only"`), not the new effective value. An unchanged
  roster therefore hashes the same before and after the upgrade, so `syncTeam`'s tamper check
  (persisted hash vs recomputed) does not mistake the upgrade for an edit and block members.
- **`team start` with a running member** whose launched access (`worker.spec.access`) differs from
  its effective access fails as today for any launch change: "`<m>`'s launch settings changed while
  its worker is running; run cafe team sync".
- **`team sync`** stops and **restarts in the same sync** a running worker whose launched access
  differs from its effective access, in either direction (read-only → write after the upgrade; write
  → read-only when a new member makes its directory shared). Today an access-only revocation is
  stopped and marked `restartWanted` but is not in the restart set (`changedWanted` comes only from a
  launch-hash change), so it stays down until `team start`: such a revoked-not-blocked member that was
  wanted is added to the restart set. The publish reserves the new write scope.
- **Daemon restart** (`restore`): members start with their effective access (the person upgraded;
  the roster is unchanged). Before starting a saved roster, `commitRosterWriteScopes(rosterDir, spec)`
  reserves its write scopes (the bootstrap returns early once the scope file exists, so a default
  writer would otherwise run unreserved). A refusal there or in the start, previously swallowed
  (`catch {}`), is pushed to `result.skipped`, which the daemon logs.
- Scope bootstrap: `restoreLocalRosterWriteScopes` uses the function, so a roster whose default
  writers were never reserved is included on the next migration; otherwise the next publish
  (`team start`/`sync`) reserves them.

### 2.4 The person sees who can do what

- `cafe team start` / `cafe team sync` print one notice to stderr when any member's access came from
  the default (why `own-directory` or `shared`):
  `Can run commands and change files (default for a working member): dev1, t1.`
  `Read-only by default because its directory is shared: dev2 (with dev3). Give it a directory of its own (for example a git worktree) to let it run commands.`
  `Set access: on a member to choose.` (lines omitted when empty)
- `cafe team status` text: each headless row ends with ` (can run commands and change files)` or
  ` (read-only: cannot run commands)` plus `, directory shared with <m>` when why is `shared`. Only for
  a roster read from this Host's disk (`--dir`/cwd); a remote roster has no access column (a mixed-
  version Host may run it differently). `--json` rows gain `access` under the same condition.

### 2.5 The playbook only asks for what the member can do

- `rosterEntries()` puts the **effective** access on each headless member's entry; none on TUI.
  `TeamRosterEntry.access` keeps its type; its meaning becomes "effective for headless" (an older
  client's renderer only reads `self.access` in the observer branch, so it stays correct).
  `teamContextFor` and `cafe team context` pass `self.access` and compute it for every entry.
- Roster line marks a read-only headless member: `rev/reviewer (read-only)`.
- Shared line "`cafe team status` (or the team roster note) is authoritative" → for a read-only
  member: "the team roster note is authoritative".
- Orchestrator: "Assign anything that needs a command (tests, a build, a checkout, a commit) to a
  member that can run commands; members marked (read-only) cannot." The `cafe_ask --help` hint is
  dropped (a tool has no `--help`; the toolFeatures line already covers older builds).
- Member with read-only access: the three command lines (branch+commit, paste the test output, review
  by checkout + running tests) become: "You are read-only here: you can read files but cannot run
  commands or change files. If an Order needs a command run (tests, a build, a checkout), say so in
  your reply and name a member who can run it; never report a result you did not see." "Include the
  command you ran" becomes "quote what you read (file and line)".
- Observer with read-only access: the `cafe channel threads` / `--full` lines become "You cannot run
  commands: the digest is your view of the channel; ask the orchestrator for a Thread's detail."
- TUI members (no `access` on the entry) and `write` members keep today's text.

## 3. Out of scope

- No filesystem sandbox for pi/omp `write` (no such mechanism exists; stated, not invented).
- No duty-name heuristics or warnings keyed on duty names.
- No change to TUI access (#127), `cafe barista start`, or the real-path overlap rule.

## 4. Tests

- `memberAccess` table incl. lexical overlap (`.` vs `.`, `.` vs `worktrees/dev` under a TUI,
  `../a` vs `.`, explicit write vs default) and order independence.
- Supervisor: plain member launches without the read-only probe (normal tools); front door/observer
  still probed; teamlab shape (TUI orch at `.`, headless `worktrees/*` without access) commits and
  starts with read-only members; a sync state written with the old hash + unchanged roster → `team
  sync` restarts the read-only worker as write and does not block it; `team start` on it says "run
  cafe team sync".
- `renderTeamPlaybook`: read-only member/observer/orchestrator texts; `write` member keeps r48 lines.
- Daemon: registration playbook of a `write` observer contains the ledger line.
- CLI: `team status` text/JSON access for a local roster; start notice.
- README example: parses, t1 gets its own directory and resolves to write.

## 5. Docs

README/README_zh team section (default, what write means, t1's directory), v4-11 §access pointer,
ADR-0005 amendment note, handoff §4 rule.

## 6. Review of rev.1 (independent, "approve with changes") and what changed

1 (high) hash compare made the upgrade either a silent mismatch or a block → §2.3 declared-access
hash + start/sync paths. 2 (high) restore swallowed errors → §2.3 skipped. 3 (high) TUI root + headless
subdirs would fail → §2.1 overlap clause (default never conflicts). 4 call sites → §2.2. 5 ADR-0005 +
network start → §2.1. 6 read-only lines still naming commands → §2.5. 7 `team context` entries → §2.5.
8 mixed-version access display → §2.4 local only. 9 details → §2.4 notice wording, README.

Review of rev.2: 1 (high) an access-only revocation was stopped but not restarted in the same sync →
§2.3 restart set. 2 (medium) the default can still meet a real-path refusal outside its roster → §2.1
claim narrowed + error hint. 3 (medium) restore ran a default writer unreserved → §2.3 commit scopes
before start. 4 (low) notice names the fix; no `dir` = `.`.

Code review (r50, "approve with changes", no high): (medium) an upward change was stopped as a safety
revocation before the preflight, so a failed sync left it stopped and a later fixed sync never
restarted it → an upward change stops with the ordinary stops after the preflight, and a member left
`restartWanted` by an earlier failed sync restarts. (low) bootstrap reserves rosters one by one;
restore without the whole roster keeps defaults read-only (fail closed); restore log says
"restore/reap skipped". (low) read-only wording "what you found" / "what you actually read".
(test) notice-close used a 5 s deadline that also closes "done"; now 60 s so only the reply can.
