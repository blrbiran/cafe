# Teams and channels

[Project home](../../README.md) · [中文](teams_zh.md) · [Run one team goal](team-goals.md)

A `.cafe` may declare one team. **It must list exactly one orchestrator**: the
team's front door. Each member is one process with its own duty, directory and
channel; `cafe team start` fills in the missing headless members while leaving
sessions you started yourself alone. cafe never creates worktrees or merges
branches — point a member at a directory you prepared.

```yaml
name: myproj
description: what this repository is
team:
  channel: myproj-dev        # optional: defaults to a sanitized team name
  members:
    - { name: orch,  duty: orchestrator, mode: headless, dir: . }
    - { name: arch,  duty: architect,    mode: tui,      dir: ../myproj-arch }
    - { name: dev1,  duty: developer,    mode: headless, dir: ../myproj-dev1 }
    - { name: t1,    duty: tester,       mode: headless, dir: ../myproj-t1 }
    - { name: watch, duty: monitor, observer: true, channels: [myproj-dev, default], mode: tui }
```

```bash
cafe team start            # start missing headless members (headless pi by default)
cafe team start dev1       # only one member (the full roster is still published)
cafe team sync --dry-run   # preview which workers would start, restart or stop
cafe team sync             # apply .cafe and start, restart or stop managed members
cafe team status           # local roster, online members, current Thread, revision
cafe team status <team>    # look up a published team from any directory
cafe team status --all     # list published teams, including offline teams
cafe team context <member> # print the playbook that member receives at registration
cafe team stop             # stop supervised members; TUI sessions are untouched
cafe team stop repo        # from any directory, by the team's name (also start and sync); for stop and start, a member's name wins
cafe team remove <team>    # stop managed workers and remove the roster; close open TUIs first
```

`cafe team sync` applies the roster from its original directory on this Host. It
starts eligible new or reintroduced headless members and preserves a person's
`team stop`. Use `--dry-run` before applying a change; it does not change the
running roster or its workers. A daemon restart restores the last applied roster.
Background members then go on: requests they had not started, their Pi or oh-my-pi
conversation, and work they handed out. A request they were on fails, because it may
have changed something already. Stopping a member ends all of this instead.
If the file has a mistake, `sync` and `start` refuse and say what to fix, and the
running team keeps the last applied roster; `cafe team stop` still works.
In a Git repository, add `.cafe` to
`.gitignore` so branch merges do not restore an older roster; `cafe init` gives
the command, and team start/sync warn while it is tracked. A member may launch from a separate
worktree. Its registration updates presence while the published roster keeps
its membership. If `cafe team status`, `start` or `sync` runs from a member
worktree without `--dir`, it walks upward to the nearest readable team roster;
invalid copies are reported with their parse locations. Explicit `--dir` or
`--team-dir` remains strict and uses only that directory. `cafe doctor` warns
when it uses a readable parent roster. Use `agent: pi|omp|codex|claude` for the host program.
Existing `bin: pi` and `bin: omp` entries are supported.
If a member's cafe tools cannot take their own parameters on its runtime (the
extension checks this when it loads), `cafe team status` marks the member
"cafe tools unusable on this runtime" and `cafe doctor` warns (`tools`) with the
next step, instead of showing an ordinary idle member.

For a TUI member, follow the launch command printed by `cafe team start`.
Install the integration first with `cafe extension install` for pi/omp or
`cafe claude install` for Claude Code. The launch command sets the working
directory and the member identity. If you reopen a Pi or oh-my-pi session and Cafe asks you to choose a member, run `/cafe-team <member>` in that session to get a launch command for your shell. Codex uses `cafe barista run --agent codex --tui`.
Your terminal controls TUI member permissions. Cafe ignores legacy TUI `access`
settings and identifies them in `cafe doctor` and `cafe team sync`. You can remove
those settings from `.cafe`. Managed headless members still use their configured
access. A read-only Pi/OMP member can call only the read-only tools: Cafe refuses every other call
inside the member itself.

**What a headless member may do.** Without `access:`, a working member
whose directory is its own (dev1 and t1 above) **can run commands and change
files**: pi/omp start with their normal built-in tools as you — not confined to `dir` —
but load only the Cafe extension, never the extensions installed on this machine
(pi also connects no MCP server; omp has no switch for that, so its configured MCP
servers still connect; a read-only member cannot use their tools). A model from a provider that an extension adds (including
pi's built-in llama.cpp) is not available to headless members: give them a default
model from a provider in `models.json`. Cafe recognises pi/omp by name or by the
installed package that owns the executable; a wrapper script it cannot identify
starts without isolation. Codex uses its `workspace-write` sandbox, and Claude Code enables `Edit` and `Write`. The
front door and observers are read-only by default, and so is a working member
whose directory is the same as, or inside, another member's (a terminal's, a
writer's, or another working member's) — give it a directory of its own, for
example a git worktree. A git worktree counts as its own directory even inside
the team directory (`git worktree add worktrees/dev2`, then `access: write` on
that member): it has its own files, index and HEAD. Ignore it in the outer
repository; `cafe team sync` warns when it is not. Read-only pi/omp has no shell at all (read, grep, find,
ls and the cafe tools), and its playbook says so instead of asking it to run
tests. `access: read-only` or `access: write` always wins. `cafe team start/sync`
lists who got which default, and `cafe team status` shows it per member.

You can change a member between `mode: tui` and `mode: headless`, move it, or
remove it. If its terminal is still open, `cafe team sync` names that process and
asks you to close it first, so that two agents never write in one directory.

**Channels are message scopes, not permissions.** The Feed has channel chips
and the composer shows `→ #channel`; `cafe ask --channel <name>` posts
elsewhere. A member's fresh question defaults to its home channel (the first
one it lists).

**A team has one front door.** `to: <team>` and a fresh message in its channel
reach the orchestrator. When using a registered team member's Cafe tool,
use the roster name or duty to reach someone on your team. If they are
unavailable, Cafe reports it. For a direct request to a member from another
team or from a shell, use the current full address from
`cafe agents` or `cafe team status`. A member can
list `dutyAliases: ["write unit tests"]` as a hint for the orchestrator when
it chooses whom to assign. A team broadcast requires `broadcast: true` and
stays within that team. If a shared channel has no clear team scope, Cafe asks
for an explicit target. A follow-up after several team members answered
also asks for a recipient. A follow-up with no online prior recipient fails
as `responders_offline`.

In pi/omp, use `cafe_ask` with `delegate: true` and `to` while handling an Order
to create a child Thread. A retry, a fix or a hand-over continues that Thread:
`cafe_ask` with `delegate: true` and its `threadId`, and `to` when somebody else
takes over. Use `cafe thread <threadId> --children` to see the
linked tasks and their latest results.

Send a finished piece to review and testing as soon as it can be checked on its own. Do not wait for unrelated pieces. Test the merged result after combining parallel work.

A registering member receives a **team playbook** (its duty, the roster, how
to assign/report/escalate) in the registration result. When `.cafe` membership
changes, online members get one short `team/roster` note — not an Order and
not a turn. `cafe team stop` only stops workers; the roster stays.
It lists the programs it finds that stopped background members left running, such as a
preview server, and does not end them: someone may still be using one. `cafe team sync`,
`cafe team remove` and `cafe barista stop` do the same, and `cafe doctor` and the Teams
page show them later. Cafe cannot see every program; on macOS it misses system programs
such as a shell loop.

- `escalate`: a Barista can ask the sender of the Order it is handling a
  clarifying question. It creates a linked sub-Thread in the same channel and
  never falls back to routing or an implicit broadcast. A Pi/OMP member can use
  `cafe_ask({ body, escalate: true })` while handling the current Order. A Codex
  or Claude Code member has no such tool: it says what it needs in its answer,
  and your follow-up in the same Thread continues its session.
- `collect: all`: `cafe ask --collect all` keeps a multicast Thread open until
  every target answers or the deadline; silent targets are skipped, not
  counted as declines.
- An **observer** (`observer: true`) is excluded from automatic routing but can
  answer an explicitly addressed Order. It receives one
  channel digest per interval (not one message per Order) and can send fresh
  Orders. Run an observer on the Root or on the team's own Host; a child's
  digest is marked `partial` while the Root is down. Digests are only shown:
  an observer is woken for a failed Order, for a member waiting at a dialog
  while it handles an Order, and for an Order addressed to it — never for work
  of a stopped task. A dialog that holds no Order is shown to the person at the
  observer's terminal, without waking its model. A watch shows what the
  observer has seen through digests. Keep routine findings for a requested
  review. The front door can deliver verified work while supplemental review
  is pending. A required review or approval stays part of the work. Send a
  separate alert when the front door needs to act now.
  To record findings an observer needs `access: write` and a directory of its
  own (for example `dir: ../<team>-notes` plus `cafe team trust-path`). A
  pi/omp observer with write access has the same tools as a developer and can access other directories under the same OS account. The [native Barista restrictions](agents.md#codex--claude-code-supervised-by-cafe) apply to Codex and Claude Code.

Hosts and clients with different wire protocols refuse to connect. After an upgrade, open Pi and Claude Code sessions load the new version by themselves; restart open oh-my-pi sessions. See [Upgrading across protocol versions](operations.md#upgrading-across-protocol-versions).
