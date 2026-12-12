# cafe

[English](README.md) | [中文](README_zh.md)

cafe is an agent network: a message (an **Order**) from any party is routed to the agent or agents best placed to answer it (**Baristas**). Terminology lives in [GLOSSARY.md](./GLOSSARY.md); key architecture decisions in [docs/adr/](./docs/adr/).

```
                ┌──────────── Root Daemon (host A) ────────────┐
                │ authoritative Registry · relays every Order  │
                │              network-wide web UI             │
                └───────▲──────────────────────────▲───────────┘
                        │ ws (token)               │ ws (token)
            ┌───────────┴──────────┐   ┌───────────┴──────────┐
            │ Daemon (host B)      │   │ Daemon (host C)      │
            │ Registry replica     │   │ Registry replica     │
            │ routing              │   │ routing              │
            └──▲──────▲───────▲────┘   └──▲──────────▲────────┘
               │      │       │           │          │
          pi (TUI)  pi (rpc)  cafe CLI   Codex /    Claude Code / Codex
          Barista   Barista   Customer   Claude     (as Customers via
                                         Barista     cafe mcp or the skill)
```

- One **Daemon** per Host, listening on a single port (default 4777) that serves the HTTP API, the `/ws` WebSocket and the web UI.
- The Daemon where an Order starts makes the **Routing Decision**: an LLM (via the pi SDK) when `router.model` is set, otherwise keyword rules. The Order text passes through unchanged.
- While the Root is online, every Order is relayed through it (ADR-0001). While it is offline, same-host Orders still deliver and cross-host Orders go directly to the target Daemon (ADR-0004); only when that is unreachable does the Order fail with `root_unreachable`. When the Root returns, conversations from the offline period are backfilled to it.
- The Registry is replicated from the Root to every Daemon (ADR-0002). Events live in SQLite (`cafe.db`, the only authority); `~/.cafe/sessions/<date>/<threadId>.jsonl` is a one-way, near-real-time mirror for reading and grepping — editing it does not change anything (ADR-0003).

## Quick start

Requires Node ≥ 22.19.

```bash
npm i -g @blrbiran/cafe
cafe init --yes --name my-agent --description "what this agent can answer"
cafe daemon start --root
cafe doctor                       # checks each item and prints the next step; "all checks passed" when healthy, otherwise "N warnings, no failures" or the failure count
open http://127.0.0.1:4777/       # web UI
```

`cafe --help` carries the same quick start. Install the same version on every machine: incompatible protocol versions are refused, and compatible-but-different versions are flagged by `cafe daemon status` and the Network page.

On a fresh install, use `cafe daemon start` without `--root` if you're just working with local agents. The Web UI shows **Live · this machine only** when there is no configured or previously connected hub. LAN discovery still runs by default; this doesn't make the local daemon a hub. **Hub unreachable** means the daemon expects a hub but isn't connected to it. `cafe init` sets up an agent's identity in the current directory, not the daemon's network role.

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

**Read-only by default** (Codex read-only sandbox, every approval refused; Claude only Read / Grep / Glob). `--write` allows editing files inside `--dir` and nothing more; `--model <m>` picks the model. Claude uses the local `claude` login with read-only user settings; with `ANTHROPIC_API_KEY` set it switches to `--bare`. See [ADR-0005](docs/adr/0005-native-codex-claude-baristas.md).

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
directory and the member identity. Codex uses `cafe barista run --agent codex --tui`.
Your terminal controls TUI member permissions. Cafe ignores legacy TUI `access`
settings and identifies them in `cafe doctor` and `cafe team sync`. You can remove
those settings from `.cafe`. Managed headless members still use their configured
access. Cafe blocks read-only Pi/OMP launches until it can verify isolation.

**What a headless member may do (v4-24).** Without `access:`, a working member
whose directory is its own (dev1 and t1 above) **can run commands and change
files**: pi/omp start with their normal tools as you — not confined to `dir` —
and codex/claude with their `workspace-write` sandbox (confined to `dir`). The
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
- An **observer** (`observer: true`) is never routed to. It receives one
  channel digest per interval (not one message per Order) and can send fresh
  Orders. Run an observer on the Root or on the team's own Host; a child's
  digest is marked `partial` while the Root is down. Digests are only shown:
  an observer is woken for a failed Order, for a member waiting at a dialog
  in its terminal, and for an Order addressed to it. A "watch" is therefore
  the digests plus the question the front door asks it at the end of a run.
  To record findings an observer needs `access: write` and a directory of its
  own (for example `dir: ../<team>-notes` plus `cafe team trust-path`). A
  pi/omp observer with write access has the same tools as a developer and is
  not confined to that directory; codex/claude are.

**Mixed releases fail honestly.** Every Daemon advertises its feature set on
`initialize`, `/api/health` and `/api/snapshot`. A newer client talking to an
older Daemon **refuses before creating an Order** when it asks for a channel,
`escalate`, `collect: all`, a team target or team identity; a warning is not
enough when the old side would silently change who receives the message.
Registering as an observer is refused on the same rule, and `cafe team`
preflights before touching a worker. During a mixed rollout an old Host is not
given observer or channel-only records, so it cannot route to them. After
upgrading cafe, restart the daemon (`cafe daemon restart`) and the pi/Claude
session; `cafe doctor` reports a daemon that does not advertise the current
features.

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

**Attachments are opt-in.** With `cafe connector config discord allowAttachments true`, a message's files are downloaded, uploaded to the local daemon and attached to the Order; the Barista gets the text and a local path, never the file contents. Because a message URL is attacker-controlled, a download happens only when the URL is `https` and its host is exactly in `attachmentHosts` (`cdn.discordapp.com` and `media.discordapp.net` by default), and only up to `attachmentMaxMb` (default 25). A message that is only a file is accepted when attachments are enabled.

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

**Online database backup**: Run `cafe daemon backup --to /path/to/cafe-backup.db` on the machine whose data you want to save. It reads the local `CAFE_HOME`, even if `CAFE_DAEMON` points elsewhere, and works whether the local daemon is running or stopped. Unlike copying a live `cafe.db`, it includes commits in the SQLite WAL. Choose a new file in an existing directory outside `CAFE_HOME` or under its `backups` directory. On macOS and Linux, the destination must support private file permissions and hard links; the command never replaces an existing file. The output is a standalone database, not a full Home backup: copy attachment files, config and TLS state separately if you will need them to restore the Home.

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

"An Agent I cannot find in any terminal": `cafe agents` shows `claude·bg` (the Agents page: "Background session") for a Claude Code session running in the background (`claude --bg`). Attach to it and exit, or type `/cafe off` in it.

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
- **Removing a machine that is gone (v4-8).** On the hub, an offline machine's Network card has **Remove** (CLI: `cafe host forget <host>`, by id, display name or alias). It drops the machine and its agents from the Network page, `cafe doctor`, the hub's `knownDaemons` / `pinnedDaemons` / `hostNames`, and tells the other machines to drop its address, direct link and TLS pin (a pin another machine still uses is kept). Conversations are kept. It is not a ban: a machine that still has the token reappears when it connects again; to keep one out, change the network token (`cafe config set token <new>`, then every machine reconnects with it). A machine that is connected is refused (`host_online`: stop cafe on it first). See [`docs/specs/v4-8-forget-host.md`](docs/specs/v4-8-forget-host.md).
- A child whose `advertise` is unreachable from the Root (Docker/NAT) no longer poisons direct links: the Root only broadcasts addresses it has verified, and `cafe host address` (or Network → Edit address) pins a working one. A pinned address is broadcast only once a reachability probe succeeds; `cafe host address <host> --clear` falls back to the address the Root last verified.
- `cafe ask` gives up after `--timeout <seconds>` (default: no limit) and cancels the Order, and Ctrl-C cancels it too, so a stuck follow-up does not leave `thread_busy` behind. If that cancel request fails, the CLI says so instead of claiming the question was cancelled. A unicast Order whose Barista only heartbeats closes after 10 minutes. A follow-up on a busy Thread can pass `--replace` to cancel the old question. `cafe wait` on a turn older than the daemon's 200-event replay page still finishes, because the daemon reads that turn's close from the Thread file.
- When the answering Agent is a front door that delegates, its own answer ("delegated to dev…") closes the Order before the work is done. `cafe ask` and `cafe wait` keep waiting while the delegated work runs and print the result report when it comes. Once every linked task has finished they wait up to `--report-wait <seconds>` (default 120) for the report, then say it has not arrived and how to get it later (`cafe wait <threadId>`). Stopping this wait cancels nothing (`--timeout` still exits non-zero; Ctrl-C and `--wait-timeout` do not). `--no-wait-report` returns as soon as the Order closes. An MCP `cafe_ask` waits for running linked work within its `wait_seconds`.
- `POST /api/baristas` only starts `pi`, `omp`, `codex` or `claude`; it no longer accepts an arbitrary executable or argv.
- **Transport security (TLS, v4-6).** `security.mode: tls` is the default. A Root generates a CA once (`~/.cafe/tls/ca.crt` + `ca.key`, 0600) and each Daemon presents a leaf signed by it on a TLS port (`security.tls.port`, default 4778); the Web UI and loopback calls stay on plaintext 4777. Use a reachable Root address: the TLS listener directly, or the main listener for TLS discovery. On the Root, run `cafe host invite` for a fresh one-use code and `cafe config get token` for the shared token. On the new Host, run `cafe connect <host:port> --token <token> --invite <code> --ca-fingerprint <pin>`, then `cafe daemon restart`. `cafe root show` and the Web Settings drawer give the address candidates and pin with placeholders for both credentials. Until a child has joined the network it does **not** connect to the Root at all — `cafe doctor` / `cafe daemon status` show "not on the network yet" with the reason, and it retries (5 s up to 5 min). Daemon addresses on a TLS network are `wss://<host>:<tls port>`, so direct links between children are TLS too; a plaintext address (a hand-set one, or one from an older Daemon) is upgraded by asking that Host for its TLS port, never dialled in plaintext. `GET /api/tls` (CA + TLS port) is public. Verification is fail-closed — there is no plaintext fallback — and the accepting side is fail-closed too: a TLS Daemon refuses a Daemon link (a child's uplink, a direct link) that arrives on its plaintext port; the refused Host shows as "Refused: not encrypted" on the Network page and in `cafe doctor` (`tls-links`) until it is upgraded and restarted with `security.mode: tls`. A Host still trying is a `fail`; one that has not tried for 10 minutes is a `warn` with the time ("refused 29m ago"), and it is forgotten after 24 hours, so a one-off probe or a retired machine does not keep `cafe doctor` red; `cafe daemon status` says the same. With TLS on, `cafe doctor` reports the hub from the daemon's view instead of probing it itself. The CA fingerprint is the trust anchor; the per-peer check is the Host ID + key fingerprint binding recorded at enrolment, verified on every Daemon link together with the exact SAN. A leaf is renewed automatically before expiry (inside 21 days, checked every 5 minutes while running) and a renewal keeps the leaf's key, so the binding survives rotation; `cafe daemon renew-cert` reissues on demand. The leaf names every IPv4 address of the machine (office LAN, VPN, Docker bridge — not just the first), its `advertise` and any extra names in `security.tls.sans`; when an address appears later (a VPN comes up) the running Daemon reissues within 5 minutes, and `cafe doctor` names any address the leaf is missing. Add a name nobody can discover locally (a DNS name, a NAT address) with `cafe daemon renew-cert --san <name>`, which keeps it in `security.tls.sans` and works without a restart, on a child too (it asks the Root). If a Host was deliberately reinstalled and its key changed, enrol it again (`cafe host invite` on the Root, then `cafe connect … --invite <code>` on that Host). An older config.yml may still carry `security.tls.pins`; it loads and the entry is ignored. `security.mode: plaintext` is an explicit local/isolation escape hatch. See [`docs/specs/v4-6-tls.md`](docs/specs/v4-6-tls.md).

**Upgrading an existing child Host.** Older Host certificates need explicit re-enrollment. Run `cafe host invite` on the Root, then `cafe connect <root> --invite <code>` and `cafe daemon restart` on the child. Use `cafe root show` on the Root to find its reachable address and CA fingerprint. The child can still serve local requests while waiting for enrollment. `cafe doctor` shows the steps.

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
source ~/.bash_profile          # Node ≥ 22.19 (nvm); a bare ssh login may still be Node 18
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

### Upgrading to protocol 7

This release raises the wire protocol from 6 to 7 and moves `cafe.db` from schema 8 to schema 12. A Root-mediated relay (`order/relay`) now travels as `order/relay-ref`: one frame per receiving Host, naming the creation and assignment rows the receiver already has through the v16 log instead of copying them, with each target's own `body`/`history` only when the router split the question. A target whose proof has not applied yet waits in `pending_relays` and is delivered when the proof commits. Direct links (Root offline) still carry the full Order. Alongside it: the unused `threads_closed_activity` index is dropped; the prompt history reads through one partial index instead of paging the Thread; the append seq/origin counters are cached; the search index is contentless (the FTS table no longer stores a second copy of the text); and `/api/health`/`/api/metrics` carry COMMIT latency, memory, disk and the staged-event backlog.

1. Install the new release on every Host — the Root and every child — and on every machine that runs the CLI or a Connector: `npm i -g @blrbiran/cafe@<version>`.
2. Back up each Home while its daemon is stopped (`cafe daemon stop`, copy `cafe.db` and its `-wal`/`-shm`). `cafe update apply` does this into `~/.cafe/backups/<version>-pre-update/`.
3. Restart the daemon on each Host, the Root first. Its first start migrates `cafe.db` to schema 12; existing Threads are re-indexed for search by the ordinary bounded backfill, so search over old Threads may be briefly incomplete after the upgrade.
4. Restart every pi / omp (TUI) session and reload every Web tab: the protocol is refused unless both sides are 7.
5. Check `cafe daemon status` on the Root: every Host on the same version, and `schema: v12`.

### Upgrading to protocol 6

This release raises the wire protocol from 5 to 6 and moves `cafe.db` to schema 8: an accepted final answer (`order.final-accepted`) is recorded and shipped as a reference to the reply it accepts (`replyEventId`) instead of a second copy of its text; a deleted Thread's tombstone records why it was deleted; and the derived `events_totals` table went (its per-event trigger was 6% of the write pages; `/api/metrics` aggregates on demand). A person's delete (Web/CLI `cafe thread <id> --rm`) now refuses late rows of the Orders that existed then, instead of repairing the conversation back; a retention prune still repairs back. A Host on protocol 6 refuses a peer on any other protocol with `protocol_mismatch`, and `cafe update apply` will not install a release on a different protocol, so everything upgrades together, by hand:

1. Install the new release on every Host — the Root and every child — and on every machine that runs the CLI or a Connector: `npm i -g @blrbiran/cafe@<version>` (a source install: the steps above). The CLI and Connectors open `cafe.db` too, and an older cafe refuses a schema-8 database.
2. Back up each Home while its daemon is stopped: `cafe daemon stop`, then copy `cafe.db` (and `cafe.db-wal`, when present) somewhere outside `~/.cafe`. `cafe update apply` does this itself into `~/.cafe/backups/<version>-pre-update/`; a manual install does not.
3. Restart the daemon on each Host with `cafe daemon restart`, the Root first. Its first start migrates `cafe.db` to schema 8 (only the daemon migrates); `cafe daemon status` prints the schema and whether this start migrated it, and a Thread deleted before the release is treated as retention-pruned.
4. Restart every pi / omp (TUI) session and reload every Web tab: their cafe client checks the protocol too.
5. Check with `cafe daemon status` on the Root that every Host is online on the same version.

An `order.final-accepted` row written before this release keeps its text and reads as it always did; new rows name the reply by id and every reader fills the text in from the reply row (the ordered log guarantees the reply arrived first). Search still indexes the reply itself, not the reference.

### Rolling back a schema upgrade

On a managed install, `cafe update rollback` selects the previous healthy release when one is available. It checks the database schema even if the daemon is stopped and refuses to switch to a release that cannot open it. Reapplying the same release writes a separate backup rather than replacing the original one; `cafe update apply --json` reports the backup it just made.

There is no reverse migration. Before the new release accepts any writes, an operator can stop the daemon, restore a verified compatible `cafe.db` and its matching WAL/SHM files (when present) into the same Home, then start the older release. Preserve that installation's `operator.key`; copying the database alone into a new Home does not restore its operator authority. Restoring a snapshot loses writes made after it was taken. Once the new release has accepted writes, use a forward fix rather than restoring the older database.

### Upgrading to protocol 5

This release raises the wire protocol from 4 to 5 and moves `cafe.db` to schema 6: Hosts ship their event logs to each other (log shipping). The receiving Host keeps the position it has read up to in each peer's log, pages from it after a disconnect, and then follows each commit as it happens; the protocol-4 push and position pull are gone, and so are their methods and the `ordered-replication-v1` feature flag. A Host on protocol 5 refuses a peer on any other protocol with `protocol_mismatch`, and `cafe update apply` will not install a release on a different protocol, so everything upgrades together, by hand:

1. Install the new release on every Host — the Root and every child — and on every machine that runs the CLI or a Connector: `npm i -g @blrbiran/cafe@<version>` (a source install: the steps above). The CLI and Connectors open `cafe.db` too, and an older cafe refuses a schema-6 database.
2. Restart the daemon on each Host with `cafe daemon restart`, the Root first. Its first start migrates `cafe.db` to schema 6 (only the daemon migrates). Until every Host is upgraded, Hosts on different protocols do not talk to each other.
3. Restart every pi / omp (TUI) session and reload every Web tab: their cafe client checks the protocol too.
4. Check with `cafe daemon status` on the Root that every Host is online on the same version.

On first connect, each link bootstraps once from position 0: the receiver pages through the sender's whole log (in short pages, one at a time) and skips every event it already holds, writing only what it lacks. This is a one-time cost per link; it also happens again when a peer's database is replaced or restored, or when a Host changes role between Root and child. A Thread this Host pruned under the old release may come back once from a peer that still has it; the next retention sweep removes it again. `/api/health` shows each link under `replication.links` (`outbound`: state and `behind`; `inbound`: every peer, offline ones too, with `pos`, `stalled` and any orphan repair under way).

### Upgrading to protocol 4

This release raises the wire protocol from 3 to 4: Hosts send the events of one commit to each other as one frame, an Order whose route is known when it is created records its route and first assignments in its creation event, and the fixture-only strict assignment relay and roster compare-and-swap are gone. Earlier releases did the same for protocols 2 and 3. A Host on protocol 4 refuses a peer on any other protocol with `protocol_mismatch`, and the CLI and MCP server refuse a daemon on another protocol before they create anything. `cafe update apply` will not install a release on a different protocol, so upgrade by hand:

1. Install the new release on every Host: `npm i -g @blrbiran/cafe@<version>` (a source install: the steps above).
2. Restart the daemon on each Host with `cafe daemon restart`, the Root first. Until every Host is upgraded, Hosts on different protocols do not talk to each other.
3. Check with `cafe daemon status` on the Root that every Host is online on the same version.
4. Restart every pi / omp session and reload every Web tab: their cafe client checks the protocol too.

API callers that still send the old `replace: true` on `POST /api/orders` must send `replaceOrderId` (the exact Order to replace) instead.

### Database schema 5

This release moves `cafe.db` to schema 5 (the storage layer of log shipping; the wire protocol stays 4). Only the daemon migrates, the first time it starts on the new release; the CLI and a Connector open the database as they find it. An older cafe refuses a database a newer daemon migrated ("cafe.db has schema version 5, newer than this cafe"), so after upgrading the daemon, upgrade the CLI and Connectors on the same machine too (a global npm install or `npm link` updates them together). Upgrade every Host before relying on the new release's replication fixes: a Host on an older release still talks to it on protocol 4.

## oh-my-pi

The same pi extension works in oh-my-pi (omp): `cafe extension install --agent omp`, headless via `cafe barista start --dir <dir> --agent omp`. Differences are handled in [`docs/specs/v2-6-oh-my-pi.md`](docs/specs/v2-6-oh-my-pi.md).
