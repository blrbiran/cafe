# Operate and troubleshoot Cafe

[Project home](../../README.md) · [中文](operations_zh.md)

## Configuration

`~/.cafe/config.yml` (override the directory with `CAFE_HOME`):

```yaml
mode: daemon               # daemon | root (changing this needs a restart)
host: mac-mini             # part of the address; see the network guide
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

**What applies hot**: `router.*` and `root` can change without a restart. When you set a router option on a running Daemon, it checks the change before saving it. If the check fails, the previous router continues working and the change is not saved. With an explicit `CAFE_DAEMON`, the router change goes to that Daemon only. If you edit `config.yml` yourself, use `cafe router apply` to apply the saved router settings; a rejected change stays saved and is shown in `cafe config diff`. `cafe config apply` also applies the saved hub address. `mode`, `host`, `port`, `advertise`, `retention` and `discovery` take effect on `cafe daemon restart`.

`cafe root set <host:port>` and `cafe config set root <host:port>` do the same thing. A running Daemon saves the address and starts reconnecting; `applied: true` in JSON means it adopted the address, not that the hub is online. An explicitly selected Daemon (`CAFE_DAEMON`) is the only one changed; Cafe does not save locally if that Daemon cannot be reached. With no explicit target and the local Daemon stopped, the address is saved for the next start. A malformed address is not saved; use `cafe status` to check the connection. A Daemon in a container or behind NAT must set `advertise` to an address the Root can reach, otherwise the Root will not record an unreachable dial-back address.

On the same LAN, a Daemon without `root` finds the Root over mDNS; `cafe root discover` lists them manually. On a plaintext network it connects when exactly one is found (the token still has to be set by hand). On an encrypted network (the default) a hub admits only enrolled machines, so the Daemon only logs how to join: `cafe host invite` on the hub, then the `cafe connect` command it prints. `cafe daemon install` makes the Daemon start at login and restart on crash (macOS launchd / Linux systemd --user); `cafe daemon uninstall` removes it. `cafe daemon install --root` also makes this machine the Root, the same way `cafe daemon start --root` does: the role is saved in `config.yml` first and stays even if autostart fails to install; a failed install only removes its own service definition. If launchd has the job disabled (`launchctl disable`), `cafe daemon install` turns it back on and says so; `cafe daemon start` does not. If the daemon cannot start under the job (for example the port is taken), install, start and restart print the daemon's own reason, and the job keeps retrying every 10 s until the cause is fixed (`cafe daemon uninstall` stops it). On Linux, run it from a real login of that user: after `su` or `sudo -u`, export `XDG_RUNTIME_DIR=/run/user/$(id -u)` first; with no user session at all, `sudo loginctl enable-linger <user>`. See [`docs/specs/v2-3-discovery-autostart.md`](../specs/v2-3-discovery-autostart.md).

### Back up the database

SQLite (`cafe.db`) holds the authoritative conversation history. The files under `sessions/` are one-way JSONL exports for reading and grepping. [Storage decision](../adr/0003-threads-in-jsonl-metadata-in-sqlite.md)

Run `cafe daemon backup` on the machine whose database you want to save (it writes `<CAFE_HOME>/backups/<version>-<time>.db`; `--to /path/to/cafe-backup.db` chooses the file). It takes a consistent snapshot of the local `cafe.db`, including commits in the SQLite write-ahead log (WAL) at the snapshot point. The daemon can stay running. Do not copy a running daemon’s `cafe.db` by itself: the copy can open normally but silently miss recent changes. Choose a new file in an existing directory outside `CAFE_HOME` or under its `backups` directory. On macOS and Linux, the filesystem must support private file permissions and hard links. The backup opens on its own. Attachments, configuration, Connector state and keys are separate Home files. [Backup details](../superpowers/specs/2026-12-12-cafe-online-backup-design.md)

### Update or roll back

`cafe update apply --file <release.tgz>` (or `--version <x>` to download from npm) asks the daemon to update itself in place to a release of the *same* protocol. While it keeps serving, the daemon stages the release under `~/.cafe/releases/<version>` and checks it (its checksum with `--sha256`, its files and protocol, that it can open this database and run on this Node). Then it drains open Orders, stops its agents, copies the database to `~/.cafe/backups/<version>-pre-update`, and replaces itself with the new release in the same process: launchd, systemd and the autostart job see the same daemon, and its definition is never rewritten. The new release runs as a trial: once it serves it becomes `current` (and the release before it the one `cafe update rollback` returns to); if it does not serve within a minute, it goes back to the release that ran before by itself, restoring the copy when it had already moved the schema past what that release opens and had not yet joined the network. The schema only moves forward: every daemon start brings the database to its release's schema. `cafe update status` shows the releases and any update in progress; `cafe update rollback` goes back to the previous release through the daemon, or, with no daemon running, switches offline (`--restore` also puts back the copy taken before the current release, losing what was written since). Upgrades are CLI-only by design — an Order or the Web UI cannot trigger one. Updates, `connector install` and `connector remove` share `maintenance-lock.db` for the same Cafe Home. Design: [`2026-12-21-cafe-in-place-handover-design.md`](../superpowers/specs/2026-12-21-cafe-in-place-handover-design.md).

Update and rollback operate on this machine's daemon: select the Home with `CAFE_HOME`. They need that Home's local operator key, so a daemon elsewhere (`CAFE_DAEMON` pointing at another machine) refuses them. The first update's previous release is the installed cafe (npm or a checkout): with the daemon stopped, `cafe update rollback` goes back to it and starts it.

### Routing

Routing is driven mainly by each Barista's description; `router.learn` is only auxiliary: Baristas that recently declined similar questions are ranked lower, but never excluded and never outrank a better description match. `cafe stats` shows each Barista's answered/declined counts and frequent decline topics over the last 7 days. See [`docs/specs/v2-1-routing-hints.md`](../specs/v2-1-routing-hints.md).

## Verify and troubleshoot

Use `cafe --version` to identify the CLI on your PATH. Use `cafe status` to identify the running daemon for your Home. Check the matching release when following version-specific instructions.

```bash
cafe doctor               # checks daemon, identity, extension, skill, router, root; prints the next command
cafe daemon status
cafe agents               # you should see your Barista (address, role, status)
open http://127.0.0.1:4777/
```

"Installed the extension but no Agent in the web UI" — check in this order:

1. `cafe extension status`: is there a cafe entry in pi's settings, did omp link successfully;
2. the host must restart to reload extensions; `cafe daemon status` shows whether the Daemon is running;
3. Check that the current directory has a parseable `.cafe`; use `cafe init` if it does not have one;
4. `cafe doctor` prints all of the above plus the next step.

"An Agent I cannot find in any terminal": `cafe agents` shows `claude·bg` (the Agents page: "Background session") for a Claude Code session running in the background (`claude --bg`). Attach to it and exit, or type `/cafe-barista off` in it.

"Right after a restart `cafe status` shows `router: loading`": the LLM router loads in the background (usually under a second, sometimes tens of seconds); the Web UI, the Agents and the CLI work meanwhile, and a question asked during that time waits for the router instead of failing.

"`cafe daemon start` says a port is already in use": another cafe daemon (or another program) holds the main port (4777) or the TLS port (4778). A second Daemon on the same machine needs its own `port` and `security.tls.port` (`cafe config set security.tls.port 4788`); the message names which one.

A command only starts a daemon when nothing is listening on the port. If the check fails for another reason — typically a sandbox that blocks localhost, such as Codex's read-only mode — it says it cannot reach the daemon instead of starting a second one.

Commands that need a daemon (`cafe ask`, `cafe agents`, an editor's cafe extension) start one when none is running and say so on stderr, but never after `cafe daemon stop`: then they say the daemon is stopped and point at `cafe daemon start`. The stop also applies to an autostart invocation already queued by the service manager, and survives a login. Use `cafe daemon start` (or `restart`) to resume. Opening `cafe web` and explicitly starting a Barista also resume the daemon.

`cafe daemon start`, `stop`, `restart` and `status` manage only the daemon of *this* `CAFE_HOME`. They ignore `CAFE_DAEMON` and `CAFE_TOKEN`; ordinary requests such as `cafe status` and `cafe ask` still honor those variables. To isolate those ordinary requests as well, run `env -u CAFE_DAEMON -u CAFE_TOKEN CAFE_HOME=/path/to/test-home cafe …`. Cafe verifies the Home and process before stopping it.

After `cafe config set port <free-port>`, local CLI commands keep using the current listener unless you explicitly select a different address. `cafe status` shows the pending change; `cafe daemon restart` applies it. An invalid port in `config.yml` blocks `start` and `restart` with a repair command and leaves the current daemon running. You can still inspect or stop a confirmed running daemon. Read-only commands no longer create `config.yml` in an empty `CAFE_HOME`; `cafe daemon start` (or `cafe config set`) does. With `--json`, every error, including a misspelt command, is one JSON object on stdout (`{"error","message","next"?,"suggestions"?}`; `next` is the step to take) with exit code 1.

`GET /api/health` also returns `startedAt` and scoped metrics: `*SinceStart` counters reset when the daemon restarts (`eventsSinceStart`, `appendBytesSinceStart`, `metaWritesSinceStart`, `metaBytesSinceStart`), `*Total` are what the database holds (`threadsTotal`, `indexedEventsTotal`), `last*` time the most recent operation (`lastSnapshotMs`, `lastSearchMs`); `subscribedThreads` counts live thread subscriptions. The whole-table event-authority counters (`eventAuthority`) moved to `GET /api/metrics` (loopback or the daemon token), so a 100 ms liveness poll does not run them.

Network page → **Test connection** names the cause (connection refused, host not found, timeout, token, certificate) instead of "fetch failed"; saving an address the hub cannot reach says so, and the other machines keep the last address that worked. A machine whose own link to the hub is up is reported online even when the hub cannot dial its address; the result names that address, which only matters for direct links while the hub is offline. On a TLS network addresses are shown as `wss://…` (a plaintext address remembered from before TLS is not used).

Logs: `~/.cafe/daemon.log` (timestamped, capped at 16 MB with one `daemon.log.1`), `~/.cafe/daemon.stdout.log` (raw startup output), `~/.cafe/logs/barista-*.log`; a read-only mirror of each Thread in `~/.cafe/sessions/<date>/<threadId>.jsonl`.

`POST /api/baristas` only starts `pi`, `omp`, `codex` or `claude`; it no longer accepts an arbitrary executable or argv.

## Upgrading across protocol versions

> These instructions describe the source revision of this guide. If you installed from npm, use the instructions for your installed release.

This revision uses protocol 13. Every machine of a network runs the same cafe release: a daemon refuses a connection on another protocol (another machine, a CLI, a Web tab, or an agent session that loaded an older extension), and nothing is negotiated within a protocol. The daemon brings the database to schema 15 when it starts. A machine that joined a hub with an invitation runs its hub's release and follows it by itself: upgrading the network means upgrading the hub.

1. **Back up the hub's Home** if you like: `cafe daemon backup` (it writes `<CAFE_HOME>/backups/<version>-<time>.db`, never over an existing file; `--to <file>` chooses another place). Every other machine copies its own database before it updates itself.
2. **Upgrade the hub**: install the new release (`npm install -g @blrbiran/cafe`, or `git pull && npm ci` in a checkout), then run any `cafe` command at its terminal. The CLI runs the installed files, so the first command it sees on the old daemon restarts that daemon on the new release (it says so on stderr) and carries on. A script, `--json` or an agent's shell gets `protocol_mismatch` with `next: … cafe daemon restart` instead. If the restarted daemon still speaks the old protocol, this Home's autostart job runs another installation: run `cafe daemon install` from the cafe you want it to run.
3. **Every other machine follows by itself** (it joined over an encrypted network). When its daemon reconnects to the hub, it fetches the release the hub runs over the authenticated link (the network's CA and the hub's pinned identity, with its own certificate) and updates itself in place (see Update or roll back): at once when the hub's protocol changed, otherwise once none of its agents is working. `cafe daemon status` on that machine says what it is doing; `cafe update follow` does it now, and retries a release that failed there. From then on every `cafe` on that machine, its autostart job and its terminal pi/omp sessions run the hub's release. On a plaintext network, install the same release on each machine by hand instead.
4. **Open sessions**: Pi and Claude Code sessions, `cafe serve` and `cafe barista run` load the new release by themselves as soon as they are idle; the conversation stays. **Restart** oh-my-pi sessions, which cannot reload an extension, and once every session that was opened with cafe 0.3.0 or older (a refused session says so, and `cafe daemon status` lists it). Restart Connectors and reload Web tabs.

A machine still on protocol 9 or older does not follow by itself yet: install the new release on it by hand once. Windows is not supported.

`cafe update apply --file <tgz>` / `--version <x>` installs a release of the *same* protocol on this machine (see Update or roll back); it never crosses a protocol change.

### Recover after an incompatible upgrade

`cafe update rollback` checks that the previous release can open the database before it switches. A downgrade does not reverse a database migration: when the update moved the schema past what the previous release opens, stop the daemon and run `cafe update rollback --restore`, which puts back the copy taken before the update (what was written since is lost); otherwise recover forward. When npm replaced the earlier release, run it before you install that release again: it puts the database back and names the version to install. A release that failed or was rolled back is not followed again by itself until the hub runs another one or someone runs `cafe update follow`. A rollback also holds across restarts when the installed cafe is newer than the release rolled back to; installing another cafe, a follow or an apply ends it. See the [in-place update design](../superpowers/specs/2026-12-21-cafe-in-place-handover-design.md) and the design records for [protocol 5](../superpowers/specs/2026-12-09-cafe-log-shipping-v16-design.md), [protocol 6](../superpowers/specs/2026-12-10-cafe-architecture-master-plan-v17-design.md) and [protocol 7](../superpowers/specs/2026-12-10-cafe-architecture-master-plan-v18-design.md).
