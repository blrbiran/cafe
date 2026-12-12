# cafe

[English](README.md) | [中文](README_zh.md)

Cafe is a self-hosted network for AI coding agents. Ask from the CLI, Web UI or MCP and route the question to a coding agent that knows the project. You can keep the conversation on one machine or connect agents across several. Cafe works with Pi, oh-my-pi, Codex and Claude Code.

A **Customer** sends a question (an **Order**). A **Barista** answers it. A **Thread** holds the conversation and its follow-ups. See the [glossary](https://github.com/blrbiran/cafe/blob/main/GLOSSARY.md) and [architecture decisions](https://github.com/blrbiran/cafe/tree/main/docs/adr) for more.

## Quick start

Use Node.js 22.19 or later. In the project directory you want an agent to answer questions about, run:

```bash
npm i -g @blrbiran/cafe
cafe init --yes --name project-agent --description "Answers questions about this project"
cafe daemon start
cafe doctor
```

Open [the local Web UI](http://127.0.0.1:4777/). A standalone instance shows **Live · this machine only**. `cafe doctor` checks the setup and prints the next step for any issue it finds.

To try a question with a signed-in Codex CLI, start a Barista from the same directory. `cafe barista start` reports the registered address when the agent is ready. Use that address in place of `project-agent` if the short name is ambiguous.

```bash
cafe barista start --agent codex
cafe agents
cafe ask --to project-agent "Where do this project's tests live?"
```

For Pi, oh-my-pi, Claude Code or an existing terminal session, see [As a Barista](#as-a-barista). To let an agent ask questions via MCP, see [As a Customer](#as-a-customer).

### Using more than one machine

The machine you choose as the hub runs the **Root Daemon**. On a fresh Home, start it with `cafe daemon start --root`. To promote a running standalone instance, run `cafe config set mode root` and then `cafe daemon restart`. Install the same Cafe version across machines and follow [the enrollment steps](#addressing-and-access). LAN discovery can find an existing hub. The Web UI shows **Hub unreachable** when it expects a hub and cannot connect. `cafe init` creates the local agent identity only.

The main listener defaults to 4777 and the TLS listener to 4778. The sending daemon routes by rules or a configured model. The hub shares the agent registry and relays cross-machine Orders. If it goes offline, local Orders can still run and reachable peers can exchange Orders directly. The hub catches up when it returns. See [transport and recovery decisions](https://github.com/blrbiran/cafe/tree/main/docs/adr).

## Identity: `.cafe`

`.cafe` is a YAML file giving agents started in that directory a name, description and role. `cafe init` writes a commented minimal file:

```yaml
name: billing
description: "Owns the billing service: invoices, VAT, payment provider integration."
tags: [billing, invoice, vat]
scope: [~/code/billing]
role: barista        # or customer (asks only, never receives Orders)
concurrency: 1       # headless worker processes
```

- Without a `.cafe`: Customers (CLI, MCP, Claude Code / Codex) work anonymously under the directory name; Baristas (`serve`, `barista start`) need an explicit identity and are pointed at `cafe init`.
- A directory named `.cafe` is cafe's data directory (`~/.cafe`), not an identity file; `cafe init` will not overwrite it.
- A broken `.cafe` reports the file path, the missing field and a minimal template instead of a raw `EISDIR` / ZodError.
- In a Git repository, a team `.cafe` is a runtime roster that can change outside a branch merge. `cafe init` prompts you to ignore it; use `cafe init --gitignore` to write the ignore entry. `cafe team start` and `sync` warn if the roster is tracked. For an already tracked roster, add the ignore entry and run `git rm --cached .cafe` to stop merging stale copies; this keeps the working file.

Renaming and aliases (routing keys and history are untouched; see [ADR-0007](docs/adr/0007-display-names-and-aliases.md)):

```bash
cafe host rename mac-mini-2         # this Host's display name (hot)
cafe host alias old-mac-mini        # a user alias; shown first, removable
cafe host unalias old-mac-mini      # remove a user alias (automatic old names stay routable)
cafe agent rename billing@mac-mini billing-owner   # Agent display name; Address unchanged
cafe agent alias billing@mac-mini invoices         # user alias (alias-first display)
cafe agent unalias billing@mac-mini invoices
cafe daemon rename ssh1 ssh1-docker # from the Root: rename another Daemon's display name
cafe host address ssh1 30.251.57.17:4777   # Root only: pin the address others use for a machine
cafe host address ssh1 --clear             # forget the pinned address
cafe host forget ssh9                      # Root only: remove an offline machine and its agents (Network → Remove)
```

Internal `host`, `agentId` and Address never change, so old Threads/statistics stay valid. Renaming no longer adds the old name to the display candidates: it goes into `legacyAliases` and keeps routing, while `aliases` are user-added and are shown first (`alias → displayName → stable name`). The Web shows both as chips; only user aliases have a remove button.

## As a Customer

- **Claude Code / Codex (MCP recommended)**: `cafe mcp install` registers `cafe mcp` at user scope (`--dry-run` only prints the commands, `--client claude|codex` installs one). Tools: `cafe_agents`, `cafe_ask`, `cafe_wait`, `cafe_cancel`. It registers absolute node + cafe.js paths; reinstall after changing Node versions or moving the repo.
- **skill**: `cafe skill install` symlinks `~/.claude/skills/cafe` and `~/.agents/skills/cafe`. Codex references it as `$cafe`, pi as `/skill:cafe`.

How each host exposes cafe (all of them can also ask through the CLI or MCP):

| Host | Natural entry | Notes |
|---|---|---|
| Codex | `$cafe` + MCP tools | `cafe mcp install` makes Codex a **Customer**; `cafe barista start --agent codex` makes it a **Barista** |
| pi / omp | `/cafe agents\|ask\|status\|thread\|help` + `/skill:cafe` + extension tools | the extension registers `/cafe`; the skill keeps its own `/skill:cafe` namespace |
| Claude Code | `/cafe agents\|ask\|status\|thread\|help` (Customer, after `cafe commands install --agent claude`), `/cafe-barista off\|on` (plugin session control), skill, MCP | the Claude plugin owns `/cafe-barista`; `/cafe` is the same Customer entry as pi/omp |

`cafe mcp install` only lets the host **ask** other agents. To let it **answer**, start a Barista: `cafe barista start --dir <dir> --agent codex|claude`, or `cafe serve --preset codex|claude` (both read-only by default; `--write` widens it).
- **CLI**: `cafe ask "..."`, `cafe ask --to billing "..."`, `cafe ask --broadcast "..."` (explicitly ask every Barista; normal routing asks one, or at most a few when nobody clearly owns it), `cafe ask --attach ./log.txt "..."`, `cafe reply <threadId> --agent <address> --attach ./out.txt "..."` (reply as a target Barista from a script), `cafe ask --thread <id> "follow-up"`, `cafe inbox`, `cafe thread <id>`, `cafe thread <id> --download <attachmentId>`, `cafe tail` (every routed / delivered / acked / replied / closed event; `--json` for JSONL, `--host` / `--type` / `--thread` to filter, heartbeats hidden by default).
- **Web**: open `http://127.0.0.1:4777/`. The nav stays fixed and the content scrolls independently. Click a conversation to open it in a side drawer; the nav's Agents item expands to show the registered agents; Settings changes display names/aliases, the routing model and supervised Baristas; Live is the network-wide event stream.
- **Web from another device** (a laptop or phone on the same network): use the **encrypted** address `https://<this machine's address>:4778/` (the TLS port serves the same Web UI; `cafe daemon status` prints it on its `web:` line, Web Settings → "Encrypted access" lists every address). Before the first visit, make that device trust the cafe certificate: download it from Settings → "Download the cafe certificate" (or `http://<address>:4777/ca.crt`), install it as a trusted root (the steps for macOS, iOS, Windows, Android and Firefox are on that panel), and **check its fingerprint against `cafe root show` in a terminal on the cafe machine** — not against the page you downloaded it from. Trusting it lets whoever holds the cafe CA key impersonate any https site to that device; remove it when you stop using cafe. The page asks for the token once — paste the output of `cafe config get token` — and keeps it in that browser (Settings → "Forget the token on this browser"); a link `…/#token=<token>` does the same without typing (the part after `#` never reaches the server, and the page removes it from the address bar). The token travels only as an `Authorization: Bearer` header. Plain `http://<address>:4777/` still works but shows a "not encrypted" warning with a link that carries the token to the encrypted address. A machine that has not joined the network yet offers no certificate (it runs on a temporary one). See [`docs/specs/v4-9-lan-https.md`](docs/specs/v4-9-lan-https.md).

## As a Barista

### pi / omp (persistent install)

```bash
cafe extension install --agent all          # pi: writes ~/.pi/agent/settings.json; omp: omp install
cafe extension status                       # check both hosts actually load it
cafe extension install --agent pi --dry-run # only show what would be written
```

`pi -e "$(cafe pi-extension-path)"` / `omp -e ...` still work, but only for that one launch — handy for temporary debugging.

Headless Baristas (supervised by the Daemon, restarted on crash):

```bash
cafe barista start --dir ~/code/billing            # pi
cafe barista start --dir ~/code/billing --agent omp
```

`barista start` waits until the Barista registers and prints its address. If it fails at once (a missing executable, no Codex session for `--tui`, a broken `.cafe`), the command fails with the worker's own message and its log path and leaves nothing running. A worker that fails three quick starts in a row stops retrying; `cafe barista list` shows it as `failed` with the reason, and running `barista start` again replaces it.

### Codex / Claude Code (native sessions, supervised by the Daemon)

```bash
cafe barista start --dir ~/code/billing --agent codex    # codex app-server
cafe barista start --dir ~/code/billing --agent claude   # claude -p, one process per question
```

Both start read-only. Codex uses its read-only sandbox. Claude Code runs with `Read`, `Grep` and `Glob`. With `--write`, Codex switches to its `workspace-write` sandbox and Claude Code adds `Edit` and `Write` to its tool list. `--model <m>` selects the model. Claude Code uses the local login and user settings, or `--bare` when `ANTHROPIC_API_KEY` is set. [Native Barista design](https://github.com/blrbiran/cafe/blob/main/docs/adr/0005-native-codex-claude-baristas.md)

### The terminal session you are already using

```bash
cafe claude install            # install cafe's Claude Code plugin (--dry-run first)
                               # Claude Code sessions opened in a dir with .cafe then answer questions
                               # in the session: /cafe shows the address, /cafe-barista off pauses, on resumes
                               # (older plugin installs used /cafe for pause/resume; rerun `cafe claude install`)
cafe barista start --dir ~/code/billing --agent codex --tui   # attach to the Codex session in that dir
                                                             # (one session: used and named; several: pass --thread <id>)
```

Questions enter as a new turn when the session is idle; approvals stay with you in the terminal. cafe never guesses between several sessions in one directory — the command lists them and asks for `--thread <id>`, because the newest one is often the session you are typing in. If a question has not started within 120 s (busy, interrupted with Esc and no new message yet, or closed) it is declined as "temporarily unavailable". See [ADR-0006](docs/adr/0006-tui-sessions-as-baristas.md).

### Any command

```bash
cafe serve --exec "<any command>" --dir ~/code/billing    # or --preset claude|codex
```

One command run per question: prompt on stdin, answer on stdout; print `CAFE_DECLINE: reason` to decline. Follow-ups have no session and rely only on the history in the prompt.

## Teams and channels (v4-11; one front door since v4-13)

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
cafe team remove <team>    # stop managed workers and remove the roster; close open TUIs first
```

`cafe team sync` applies the roster from its original directory on this Host. It
starts eligible new or reintroduced headless members and preserves a person's
`team stop`. Use `--dry-run` before applying a change; it does not change the
running roster or its workers. A daemon restart restores the last applied roster.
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
access. Cafe blocks read-only Pi/OMP launches until it can verify isolation.

**What a headless member may do (v4-24).** Without `access:`, a working member
whose directory is its own (dev1 and t1 above) **can run commands and change
files**: pi/omp start with their normal tools as you — not confined to `dir` —
Codex uses its `workspace-write` sandbox, and Claude Code enables `Edit` and `Write`. The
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

**Channels are message scopes, not permissions.** The Feed has channel chips
and the composer shows `→ #channel`; `cafe ask --channel <name>` posts
elsewhere. A member's fresh question defaults to its home channel (the first
one it lists).

**A team has one front door.** `to: <team>` and a fresh message in its channel
reach the orchestrator. `to: <member>` addresses a member by name. Within a
team, `to: <duty>` asks the unique online member with that duty. A member can
list `dutyAliases: ["write unit tests"]` as a hint for the orchestrator when
it chooses whom to assign. A team broadcast requires `broadcast: true` and
stays within that team. If a shared channel has no clear team scope, Cafe asks
for an explicit target. A follow-up after several team members answered
also asks for a recipient. A follow-up with no online prior recipient fails
as `responders_offline`.

In pi/omp, use `cafe_ask` with `delegate: true` and `to` while handling an Order
to create a child Thread. Use `cafe thread <threadId> --children` to see the
linked tasks and their latest results.

A registering member receives a **team playbook** (its duty, the roster, how
to assign/report/escalate) in the registration result. When `.cafe` membership
changes, online members get one short `team/roster` note — not an Order and
not a turn. `cafe team stop` only stops workers; the roster stays.

- `escalate`: a Barista can ask the sender of the Order it is handling a
  clarifying question. It creates a linked sub-Thread in the same channel and
  never falls back to routing or an implicit broadcast. `cafe ask --escalate
  --parent <orderId> --parent-thread <threadId>`.
- `collect: all`: `cafe ask --collect all` keeps a multicast Thread open until
  every target answers or the deadline; silent targets are skipped, not
  counted as declines.
- `collect: any` with a current daemon: an explicit `--collect any` lets an
  acknowledged member hold the Order until its deadline instead of being marked
  skipped once someone else answers first. Using this on a Home raises its
  database schema to 13, so older Cafe releases can no longer open that Home
  (a Home that never uses it stays at 12 and remains reversible).
- An **observer** (`observer: true`) is never routed to. It receives one
  channel digest per interval (not one message per Order) and can send fresh
  Orders. Run an observer on the Root or on the team's own Host; a child's
  digest is marked `partial` while the Root is down. Digests are only shown:
  an observer is woken for a failed Order, for a member waiting at a dialog
  in its terminal, and for an Order addressed to it. A "watch" is therefore
  the digests plus the question the front door asks it at the end of a run.
  To record findings an observer needs `access: write` and a directory of its
  own (for example `dir: ../<team>-notes` plus `cafe team trust-path`). A
  pi/omp observer with write access has the same tools as a developer and can access other directories under the same OS account. The native Barista restrictions above apply to Codex and Claude Code.

Hosts and clients with different wire protocols refuse to connect. When upgrading, restart the daemon and any sessions that have the Cafe integration loaded. See [Upgrading across protocol versions](#upgrading-across-protocol-versions).

## Chat connectors (experimental)

`cafe connector` runs a Customer connector **out of process**: it turns platform messages into cafe Orders and posts the answers back. A mock connector ships for testing, and **Discord** is the first real platform.

```bash
cafe connector install packages/connector/mock   # from a source checkout
cafe connector config mock ingestPort 4899       # optional: feed events over HTTP
cafe connector start mock
curl -s -X POST 127.0.0.1:4899 -H 'content-type: application/json' \
  -d '{"channel":"demo","user":"you","eventId":"e1","text":"what does cafe do?"}'
cafe connector logs mock --follow                # heartbeats and replies
cafe connector status mock
cafe connector stop mock
```

**Discord** (needs the bot token and the **Message Content** privileged intent in the Discord Developer Portal → Bot):

```bash
cafe connector install <cafe-package>/connector/discord   # or packages/connector/discord from a checkout
cafe connector config discord token <bot token>           # stored owner-only; never echoed
cafe connector config discord allowChannels '["1234"]'    # allowlist guild/channel/user ids
cafe connector config discord allowGuilds   '["5678"]'
cafe connector start discord
cafe connector logs discord --follow
```

In a guild the bot answers only messages that mention it (`requireMention`, default on); `allowDMs` enables direct messages. Replies are posted back to the same channel, chunked to Discord's 2000-character limit; each chunk carries a stable nonce, so a crash-recovery resend cannot post the same answer twice. `allowGuilds`/`allowChannels`/`allowUsers` default to empty = allow all, so set an allowlist for a shared server. The connector installs `discord.js` into its own directory (not a cafe dependency).

**Conversations.** Messages in one channel (or DM) continue the same cafe Thread, so a follow-up keeps its context. Once the channel has been quiet for `newThreadAfterHours` (default 6, measured from the Thread's last activity), the next message starts a new Thread titled by that message. Send `/new` to start one by hand (`/new <question>` asks the question in a new Thread at once); in a guild, mention the bot first as usual.

**Attachments are opt-in.** With `cafe connector config discord allowAttachments true`, a message's files are downloaded, uploaded to the local daemon and attached to the Order; the Barista receives the message text and a local path it can open when needed. Because a message URL is attacker-controlled, a download happens only when the URL is `https` and its host is exactly in `attachmentHosts` (`cdn.discordapp.com` and `media.discordapp.net` by default), and only up to `attachmentMaxMb` (default 25). A message that is only a file is accepted when attachments are enabled.

A connector is a directory with `cafe-connector.json` (name, entry, permissions, configSchema) and an entry that uses `@cafe/connector`'s `defineConnector`. State lives in `CAFE_HOME/connector-data/<name>/`; logs in `CAFE_HOME/logs/connector-<name>.log`. `install` copies the directory and links the SDK into its `node_modules`; the SDK ships with the package (`connector/`), so a connector installed from a published cafe resolves `@cafe/connector` too. A connector runs under a supervisor: if it exits unexpectedly it is restarted with backoff, and after 5 exits within a minute it is left `crashed` (check `cafe connector logs`) instead of looping forever. Tune with `CAFE_CONNECTOR_MAX_RESTARTS` / `CAFE_CONNECTOR_WINDOW_MS` / `CAFE_CONNECTOR_BACKOFF_MS`.

## Configuration

`~/.cafe/config.yml` (override the directory with `CAFE_HOME`):

```yaml
mode: daemon               # daemon | root (changing this needs a restart)
host: mac-mini             # part of the address; see renaming below
port: 4777                 # changing the port needs a restart
token: <shared token>      # required for LAN connections; loopback connections need no token
advertise: 192.168.1.10    # address other machines can reach; must be set explicitly in containers/NAT
root: 192.168.1.10:4777    # when mode=daemon
router:
  model: anthropic/claude-haiku-4-5   # via pi's auth.json; unset = rules routing
  fallback: rules          # rules | root (ask the Root to route when no local LLM)
  learn: true              # use the last 7 days of declines to order equally-matching Baristas
discovery: true            # LAN mDNS: the Root answers, Daemons without root look for one
retention:
  days: 90                 # optional; unset = never auto-prune, use `cafe prune --older-than N [--yes]`
```

**What applies hot**: `router.model` and `root` are applied to the running Daemon through `/api/reload`; `mode`, `host`, `port`, `advertise`, `retention` and `discovery` need a restart. `cafe config set` now says which case applies (`applied` vs `saved; restart required: cafe daemon restart`), `cafe config diff` lists every file-vs-running difference, `cafe config apply` applies the hot keys, and `cafe daemon restart` applies the rest. `cafe status` shows daemon, router, root, traffic, pending config and the next command in one screen.

`cafe root set <addr>` and `cafe config set <k> <v>` both update the file; `cafe root set` also updates the live connection. A Daemon in a container or behind NAT must set `advertise` to an address the Root can reach, otherwise the Root will not record an unreachable dial-back address.

On the same LAN, a Daemon without `root` finds the Root over mDNS (auto-connects only when exactly one is found); `cafe root discover` lists them manually. The token still has to be set by hand. `cafe daemon install` makes the Daemon start at login and restart on crash (macOS launchd / Linux systemd --user); `cafe daemon uninstall` removes it. See [`docs/specs/v2-3-discovery-autostart.md`](docs/specs/v2-3-discovery-autostart.md).

**Online database backup.** SQLite (`cafe.db`) holds the authoritative conversation history. The files under `sessions/` are one-way JSONL exports for reading and grepping. [Storage decision](https://github.com/blrbiran/cafe/blob/main/docs/adr/0003-threads-in-jsonl-metadata-in-sqlite.md)

Run `cafe daemon backup --to /path/to/cafe-backup.db` on the machine whose database you want to save. It takes a consistent snapshot of the local `cafe.db`, including commits in the SQLite write-ahead log (WAL) at the snapshot point. The daemon can stay running. Do not copy a running daemon’s `cafe.db` by itself: the copy can open normally but silently miss recent changes. Choose a new file in an existing directory outside `CAFE_HOME` or under its `backups` directory. On macOS and Linux, the filesystem must support private file permissions and hard links. The backup opens on its own. Attachments, configuration, Connector state and keys are separate Home files. [Backup details](https://github.com/blrbiran/cafe/blob/main/docs/superpowers/specs/2026-12-12-cafe-online-backup-design.md)

**Controlled update / rollback**: `cafe update apply --file <release.tgz>` (or `--version <x>` to download from npm) stages the release under `~/.cafe/releases/<version>`, drains open Orders (`cafe daemon drain`), stops the daemon, atomically switches the `current` symlink, starts the new code and health-checks it. If the new release fails its health check, the updater attempts to restart the previous release; switching binaries does not undo a database migration. `cafe update status` / `check` / `rollback` report and control this; `--sha256` verifies the tarball (optional, warns when absent). Upgrades are CLI-only by design — an Order or the Web UI cannot trigger one. `update apply`, `update rollback`, `connector install` and `connector remove` share `maintenance-lock.db` for the same Cafe Home. A legacy `update.lock` causes `legacy_update_lock`. Confirm all maintenance processes have exited before removing that marker. See [`docs/specs/v4-2-update-rollback.md`](docs/specs/v4-2-update-rollback.md).

Routing is driven mainly by each Barista's description; `router.learn` is only auxiliary: Baristas that recently declined similar questions are ranked lower, but never excluded and never outrank a better description match. `cafe stats` shows each Barista's answered/declined counts and frequent decline topics over the last 7 days. See [`docs/specs/v2-1-routing-hints.md`](docs/specs/v2-1-routing-hints.md).

## Verify and troubleshoot

```bash
cafe doctor               # checks daemon, identity, extension, skill, router, root; prints the next command
cafe daemon status
cafe agents               # you should see your Barista (address, role, status)
open http://127.0.0.1:4777/
```

"Installed the extension but no Agent in the web UI" — check in this order:

1. `cafe extension status`: is there a cafe entry in pi's settings, did omp link successfully;
2. the host must restart to reload extensions; `cafe daemon status` shows whether the Daemon is running;
3. `cafe init` confirms the current directory has a parseable `.cafe`;
4. `cafe doctor` prints all of the above plus the next step.

"An Agent I cannot find in any terminal": `cafe agents` shows `claude·bg` (the Agents page: "Background session") for a Claude Code session running in the background (`claude --bg`). Attach to it and exit, or type `/cafe-barista off` in it.

"Right after a restart `cafe status` shows `router: loading`": the LLM router loads in the background (usually under a second, sometimes tens of seconds); the Web UI, the Agents and the CLI work meanwhile, and a question asked during that time waits for the router instead of failing.

"`cafe daemon start` says a port is already in use": another cafe daemon (or another program) holds the main port (4777) or the TLS port (4778). A second Daemon on the same machine needs its own `port` and `security.tls.port` (`cafe config set security.tls.port 4788`); the message names which one.

A command only starts a daemon when nothing is listening on the port. If the check fails for another reason — typically a sandbox that blocks localhost, such as Codex's read-only mode — it says it cannot reach the daemon instead of starting a second one.

`cafe daemon stop` / `restart` only act on the daemon of *this* `CAFE_HOME`: the daemon reports an id of its home in `/api/health`, and a daemon that belongs to another home (or a `CAFE_HOME` with no `config.yml`) is refused instead of being shut down. Read-only commands no longer create `config.yml` in an empty `CAFE_HOME`; `cafe daemon start` (or `cafe config set`) does. With `--json`, every error, including a misspelt command, is one JSON object on stdout (`{"error","message","suggestions"?}`) with exit code 1.

`GET /api/health` also returns `startedAt` and scoped metrics: `*SinceStart` counters reset when the daemon restarts (`eventsSinceStart`, `appendBytesSinceStart`, `metaWritesSinceStart`, `metaBytesSinceStart`), `*Total` are what the database holds (`threadsTotal`, `indexedEventsTotal`), `last*` time the most recent operation (`lastSnapshotMs`, `lastSearchMs`); `subscribedThreads` counts live thread subscriptions. The unscoped names (`events`, `threads`, …) are kept for one release. The whole-table event-authority counters (`eventAuthority`) moved to `GET /api/metrics` (loopback or the daemon token), so a 100 ms liveness poll does not run them.

Network page → **Test connection** names the cause (connection refused, host not found, timeout, token, certificate) instead of "fetch failed"; saving an address the hub cannot reach says so, and the other machines keep the last address that worked. A machine whose own link to the hub is up is reported online even when the hub cannot dial its address; the result names that address, which only matters for direct links while the hub is offline. On a TLS network addresses are shown as `wss://…` (a plaintext address remembered from before TLS is not used).

Logs: `~/.cafe/daemon.log` (timestamped, capped at 16 MB with one `daemon.log.1`), `~/.cafe/daemon.stdout.log` (raw startup output), `~/.cafe/logs/barista-*.log`; a read-only mirror of each Thread in `~/.cafe/sessions/<date>/<threadId>.jsonl`.

### Addressing and access

- The daemon answers only to a `Host` header that belongs to this machine (`localhost`, `127.0.0.1`, its own host name, `advertise` or one of its IPs). A page that reached it through DNS rebinding is refused, including its static files.
- A request that carries a foreign `Origin` cannot write. A write is accepted only when the `Origin` names exactly the scheme, host and port the request arrived on — a different port or scheme on a trusted hostname is refused too. The Web UI and CLI keep working; `curl`/MCP send no `Origin` and are unaffected. Loopback still needs no token; remote access still does.
- `advertise` may be a bare host (`192.168.1.20`) or `host:port`. A port already in it is not doubled. `cafe root set` and `cafe connect` validate the address before writing it (and `POST /api/root` refuses a malformed one), so a stopped daemon is never pointed at an address it cannot parse.
- **Remove a retired machine.** On the hub, use **Remove** on the offline machine's Network card or run `cafe host forget <host>`. This removes the machine and its agents from the network view. Conversation history stays. [Host removal design](https://github.com/blrbiran/cafe/blob/main/docs/specs/v4-8-forget-host.md)
- A child whose `advertise` is unreachable from the Root (Docker/NAT) no longer poisons direct links: the Root only broadcasts addresses it has verified, and `cafe host address` (or Network → Edit address) pins a working one. A pinned address is broadcast only once a reachability probe succeeds; `cafe host address <host> --clear` falls back to the address the Root last verified.
- `cafe ask --wait-timeout <seconds>` returns control and leaves the Order running. `--timeout <seconds>` also requests cancellation while the Order is open, except when a member is waiting for your answer. On an ordinary question Ctrl-C requests cancellation. While waiting for a delegated result report or for your answer to a Cafe clarification, Ctrl-C stops the wait and leaves the work running. Use `cafe wait <threadId> --order <orderId>` to wait for a specific turn, or `cafe thread <threadId> --order <orderId>` to inspect it. When the close records open linked tasks, that view shows the count observed by the closing Host. Use `cafe thread <threadId>` for current progress, or add `--children` to see the linked tasks.
- When the answering Agent is a front door that delegates, its own answer ("delegated to dev…") closes the Order before the work is done. `cafe ask` and `cafe wait` keep waiting while the delegated work runs and print the result report when it comes. Once every linked task has finished they wait up to `--report-wait <seconds>` (default 120) for the report, then say it has not arrived and how to get it later (`cafe wait <threadId>`). Stopping this wait cancels nothing (`--timeout` still exits non-zero; Ctrl-C and `--wait-timeout` do not). `--no-wait-report` returns as soon as the Order closes. An MCP `cafe_ask` waits for running linked work within its `wait_seconds`.
- `POST /api/baristas` only starts `pi`, `omp`, `codex` or `claude`; it no longer accepts an arbitrary executable or argv.
- **Enroll a machine over TLS.** On the hub, run `cafe root show` for the reachable address and CA fingerprint, `cafe host invite` for the one-use code, and `cafe config get token` for the shared token. On the joining machine, run `cafe connect <host:port> --token <token> --invite <code> --ca-fingerprint <pin>` with those values and start or restart its daemon. Confirm the connection with `cafe daemon status`. TLS is the default for daemon links. If an SSH tunnel forwards only the hub’s TLS listener to a different port, use the tunnel’s `host:port` (without a scheme) as the address in `cafe connect`. See the [TLS guide](https://github.com/blrbiran/cafe/blob/main/docs/specs/v4-6-tls.md) for certificate renewal, custom addresses and troubleshooting.

## Package layout

| Package | Purpose |
|---|---|
| `packages/protocol` | Wire types and zod schemas, `Peer` (request/response/notification), `CafeClient` (agent-side client), `.cafe` discovery |
| `packages/daemon` | Daemon/Root, Registry, Router (rules / LLM), Store, HTTP+WS server, headless Barista supervisor |
| `packages/cli` | The `cafe` command; `src/bridge/` bridges Codex / Claude Code Baristas, `src/mcp.ts` is `cafe mcp` |
| `packages/pi-extension` | pi extension: makes pi a Barista (TUI or headless) and provides `cafe_ask` and friends |
| `packages/web` | Web UI (React 19 + Vite + Tailwind v4), served by the Daemon after build |
| `skills/cafe` | Skill for Claude Code / Codex / pi |

## Development

The source is TypeScript run directly by Node's type stripping — no build step.

```bash
npm install
npm run typecheck
npm run test:changed         # Tier 1, after each change: only the tests related to the diff from
                             #   the merge base with main (import graph; untracked files count)
npm test -- tests/x.test.ts  # an explicit file list: also a light run
npm test                     # Tier 2, once before merging: the full vitest suite (multi-daemon
                             #   end-to-end tests, fake baristas, fake LLM). Two groups: "in-process"
                             #   (up to half the cores), then "process" (spawns the CLI/pi/TLS tools;
                             #   up to 4 workers); each gets half the idle cores at the current load
                             #   (at least 2), printed at the start. A full run waits for any other
                             #   heavy test job (lock file in the temp dir), then reruns each failing
                             #   file alone up to 2 times: one that passes is reported as intermittent
                             #   and appended to tests/.flaky.jsonl; one that keeps failing fails the run.
                             #   `npx vitest run` is the same isolated run (scratch CAFE_HOME, no
                             #   CAFE_TOKEN). CAFE_TEST_TIME_SCALE=2 enlarges every test timer.
npm run test:stress          # Tier 3, when the diff touches replication/storage: the multi-Host test
                             #   set on the branch and on the merge base, interleaved (--rounds 3);
                             #   fails only on failures the base does not have (--force to run anyway)
npm run gate:release         # Tier 4, before a release: full suite, stress, page gate, routing:eval,
                             #   authority drill, test:release. Docs-only changes need no test run.
CAFE_TEST_REAL_RUNTIMES=1 npm test -- tests/runtime-probe.test.ts   # also probe the installed pi/omp (test:release does)
npm run build:web            # build the web UI → packages/web/dist
npm run perf:tls             # TLS cost vs plaintext on one scratch daemon (report, not a gate)

npm link --workspace @cafe/cli    # optional: put `cafe` on PATH
cafe daemon start --root
cafe barista start --dir ~/code/some-repo
cafe ask "who knows about this?"
open http://127.0.0.1:4777/
```

Publishing (maintainers): `npm version <x.y.z>` → `npm run test:release` (pack, install into a temp prefix and smoke-test, no model calls) → `npm publish ./release`. See [`docs/specs/v2-7-publishing.md`](docs/specs/v2-7-publishing.md).

### Upgrade an existing source install

The Daemon is a long-running process: `npm run build:web` does **not** switch a running Daemon to new code. Update the files, then restart it:

```bash
git pull
node --version                  # use Node.js 22.19 or later
npm install
npm run build:web
npm link --workspace @cafe/cli
cafe daemon restart             # required: builds do not reload the daemon
cafe extension install --agent pi
cafe extension install --agent omp   # optional; omp install is an alias of omp plugin install
cafe daemon status              # version should now match package.json
cafe status                     # daemon / router / pending config in one screen
cafe doctor
```

Changing the Node version (or moving the repo) invalidates the absolute paths recorded by `cafe daemon install`, `cafe mcp install` and `cafe claude install`; run them again. In a container or behind NAT, set `advertise` to an address the Root can reach. Running pi / omp sessions keep their old extension until the host restarts.

### Upgrading across protocol versions

This branch uses protocol 7. A daemon opens the database at schema 12; a Home that commits a `local-collection` policy is raised to the schema 13 fence (see below). Check your running daemon with `cafe daemon status`. Plan a maintenance window for the hub and its peers. `cafe update apply` requires a matching wire protocol.

1. Stop the daemons on every Host, including the hub, and retain a verified pre-upgrade database backup for each Home. If the outgoing build provides `cafe daemon backup`, run it after stopping the daemon. Otherwise, preserve the stopped database and any matching SQLite sidecar files as one set. Keep the Home's configuration, operator key, attachments, TLS material and Connector state if you need to recover the full installation.
2. Install the same new Cafe version on every Host and on machines that run the CLI or a Connector. Start the hub first, then its peers. The daemon migrates the database on first start and rebuilds the search index in the background when needed.
3. Restart the Pi, oh-my-pi and Claude Code sessions using Cafe, restart Connectors, and reload Web tabs. Check `cafe daemon status` for the expected schema and connected Hosts.

**Rollback.** `cafe update rollback` checks database compatibility before switching binaries. A downgrade does not reverse a database migration. Before the new release accepts any writes, you can stop it and restore its verified pre-upgrade database into the same Home with the original operator key. Once it accepts writes, use a forward fix to preserve them. A Home that committed a local-collection policy is at schema 13; an older release refuses to open it, and the updater refuses that downgrade instead of starting a release that cannot run. See the [updater specification](https://github.com/blrbiran/cafe/blob/main/docs/specs/v4-2-update-rollback.md) and the design records for [protocol 5](https://github.com/blrbiran/cafe/blob/main/docs/superpowers/specs/2026-12-09-cafe-log-shipping-v16-design.md), [protocol 6](https://github.com/blrbiran/cafe/blob/main/docs/superpowers/specs/2026-12-10-cafe-architecture-master-plan-v17-design.md) and [protocol 7](https://github.com/blrbiran/cafe/blob/main/docs/superpowers/specs/2026-12-10-cafe-architecture-master-plan-v18-design.md).

## oh-my-pi

The same pi extension works in oh-my-pi (omp): `cafe extension install --agent omp`, headless via `cafe barista start --dir <dir> --agent omp`. Differences are handled in [`docs/specs/v2-6-oh-my-pi.md`](docs/specs/v2-6-oh-my-pi.md).
