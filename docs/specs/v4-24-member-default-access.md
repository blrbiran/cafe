# v4-24 — A working team member can run commands by default; the playbook says what each member can do (r50)

Status: rev.1 (2026-12-02). Owner approved the direction in round 50 (ledger #282): "a headless member
that cannot run bash is useless". Amends v4-11 §access and the supervisor's "headless default read-only".

## 1. What breaks

- **#282.** Every member's playbook says "check out the exact commit … and run its tests yourself"
  (r48, owner option b) and "when you say tests pass, paste the command and its raw output". A headless
  pi/omp member without `access:` is **read-only by default**, and read-only there means the tool
  allowlist `read,grep,find,ls` + `cafe_*`: **no bash at all**. So it is told to do what it cannot.
- **Our own README** declares `dev1 (developer)` and `t1 (tester)` headless with no `access:` — both
  start read-only and can neither edit nor run a test. The default makes the example team useless.
- **Pre-existing bug found while reading:** the daemon renders the registration playbook with a `self`
  that drops `access` (`daemon.ts` `teamContextFor`), and `cafe team context` drops it too, so a
  `write` observer got the read-only observer text until the next roster update re-rendered it.

## 2. Design

### 2.1 The default follows the member's structural role, not its duty name

One function in `@cafe/protocol`, used everywhere (supervisor, daemon roster entries, CLI):

```
memberAccess(member: { mode?, access?, duty?, observer? }): "read-only" | "write" | "host-managed"
  mode tui            → "host-managed"   (unchanged: the person's terminal governs it)
  access set          → that value       (unchanged: explicit always wins)
  observer: true      → "read-only"
  front door (duty orchestrator, isOrchestratorDuty) → "read-only"
  otherwise           → "write"          (NEW: was "read-only")
```

- Front door and observer are structural facts of the roster (v4-13: exactly one orchestrator;
  `observer: true`), not free-form duty names, so the rule is predictable. Both roles are, by their
  own playbook, coordinators/readers ("answer yourself only when it needs no file changes and no
  commands beyond reading"; "do not take over the fix").
- `daemon/src/team-paths.ts` `effectiveMemberAccess` delegates to it (keeps its TUI check), and the
  supervisor's launch spec uses it instead of `member.access === "write"`.
- What `write` means is unchanged and is stated plainly in the docs: pi/omp start with their normal
  tools **as the person** (not confined to `dir`); codex/claude use the Bridge's `workspace-write`
  sandbox (confined to `dir`, never full access — ADR-0005 still holds).
- `cafe barista start` outside a roster is **unchanged** (read-only default, ADR-0005).

### 2.2 Write scopes stay exclusive; the refusal says what to do

Unchanged rule: two write scopes in one roster may not be the same directory or nest (TUI terminals
reserve their directory too). With the new default this is met more often (two working members at
`dir: .`), so the error names the cause and the fix:

```
t1 would overlap a write scope reserved by dev1 in /repo — both can change files there (a working
member's default is access: write). Give each its own directory (for example a git worktree), or set
access: read-only on one of them.
```

(The same suffix on the "terminal directory" variant.) No automatic downgrade: silently making one
member read-only would bring the #282 trap back.

### 2.3 The person sees who can do what

- `cafe team start` / `cafe team sync`: when at least one headless member **without** `access:`
  resolves to `write`, print one notice to stderr:
  `Can run commands and change files (a working member's default): dev1, t1. Set access: read-only on a member to keep it read-only.`
- `cafe team status` (text): each headless row ends with ` (can run commands and change files)` or
  ` (read-only: cannot run commands)`; `--json` rows gain `access` (`read-only` | `write`; TUI rows
  keep their existing fields). TUI rows unchanged.
- Transition: the launch hash already includes the effective access, so a running member whose
  default changed is restarted by the next `team start`/`team sync` (the existing revoke/upgrade
  path); the notice above explains why.

### 2.4 The playbook only asks for what the member can do

- `rosterEntries()` (daemon) puts the **effective** access on each headless member's entry
  (`read-only` | `write`), none on a TUI member. `TeamRosterEntry.access` keeps its type; its meaning
  becomes "effective for headless". `teamContextFor` and `cafe team context` pass `self.access`
  (fixes the bug in §1).
- Roster line: a read-only headless member is listed as `rev/reviewer (read-only)`.
- Orchestrator: one more line — "Assign anything that needs a command (tests, a build, a checkout,
  a commit) to a member that can run commands; members marked (read-only) cannot."
- Member with `access: read-only` (now only when the roster says so): the three command lines
  (branch+commit after changing files, paste the test output, review by checking out and running the
  tests) are replaced by:
  "You are read-only here: you can read files but cannot run commands or change files. If an Order
  needs a command run (tests, a build, a checkout), say so in your reply and name a member who can
  run it; never report a result you did not see."
  The scope/boundary lines and "include the command you ran and its raw output" stay (they also
  cover a reader quoting what it read).
- Observer with `access: read-only`: the two lines that name shell commands (`cafe channel threads`,
  `--full`) are replaced by "You cannot run commands: the digest is your view of the channel; ask the
  orchestrator when you need a Thread's detail." Write observers are unchanged.
- TUI members (no `access` on the entry) and `write` members keep today's text.

## 3. Out of scope

- No filesystem sandbox for pi/omp `write` (no such mechanism exists; stated, not invented).
- No duty-name heuristics (`reviewer`, `tester`), no warnings keyed on duty names.
- No change to TUI access semantics (#127) or to `cafe barista start`.

## 4. Tests

- `memberAccess` table: tui / explicit read-only / explicit write / observer / orchestrator / plain.
- Supervisor: a roster member with no `access` launches with the normal tools (no read-only probe);
  orchestrator and observer still go through the probe; overlap message carries the new suffix.
- `renderTeamPlaybook`: read-only member has no "run its tests yourself" / "git checkout --detach",
  has the read-only line; write member keeps the r48 lines; orchestrator line + `(read-only)` marker;
  read-only observer has no `cafe channel threads`.
- Daemon registration playbook for a `write` observer contains the ledger line (the §1 bug).
- CLI: `team status` text/JSON shows the access; `team start` prints the default notice once.
- README example parses and its write scopes do not overlap (t1 gets its own directory).
