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

**What applies hot**: `router.model` and `root` are applied to the running Daemon through `/api/reload`; `mode`, `host`, `port`, `advertise`, `retention` and `discovery` need a restart. `cafe config set` now says which case applies (`applied` vs `saved; restart required: cafe daemon restart`), `cafe config diff` lists every file-vs-running difference, `cafe config apply` applies the hot keys, and `cafe daemon restart` applies the rest. `cafe status` shows daemon, router, root, traffic, pending config and the next command in one screen.

`cafe root set <addr>` and `cafe config set <k> <v>` both update the file; `cafe root set` also updates the live connection. A Daemon in a container or behind NAT must set `advertise` to an address the Root can reach, otherwise the Root will not record an unreachable dial-back address.

On the same LAN, a Daemon without `root` finds the Root over mDNS; `cafe root discover` lists them manually. On a plaintext network it connects when exactly one is found (the token still has to be set by hand). On an encrypted network (the default) a hub admits only enrolled machines, so the Daemon only logs how to join: `cafe host invite` on the hub, then the `cafe connect` command it prints. `cafe daemon install` makes the Daemon start at login and restart on crash (macOS launchd / Linux systemd --user); `cafe daemon uninstall` removes it. `cafe daemon install --root` also makes this machine the Root, the same way `cafe daemon start --root` does: the role is saved in `config.yml` first and stays even if autostart fails to install; a failed install only removes its own service definition. If launchd has the job disabled (`launchctl disable`), `cafe daemon install` turns it back on and says so; `cafe daemon start` does not. If the daemon cannot start under the job (for example the port is taken), install, start and restart print the daemon's own reason, and the job keeps retrying every 10 s until the cause is fixed (`cafe daemon uninstall` stops it). On Linux, run it from a real login of that user: after `su` or `sudo -u`, export `XDG_RUNTIME_DIR=/run/user/$(id -u)` first; with no user session at all, `sudo loginctl enable-linger <user>`. See [`docs/specs/v2-3-discovery-autostart.md`](../specs/v2-3-discovery-autostart.md).

### Back up the database

SQLite (`cafe.db`) holds the authoritative conversation history. The files under `sessions/` are one-way JSONL exports for reading and grepping. [Storage decision](../adr/0003-threads-in-jsonl-metadata-in-sqlite.md)

Run `cafe daemon backup` on the machine whose database you want to save (it writes `<CAFE_HOME>/backups/<version>-<time>.db`; `--to /path/to/cafe-backup.db` chooses the file). It takes a consistent snapshot of the local `cafe.db`, including commits in the SQLite write-ahead log (WAL) at the snapshot point. The daemon can stay running. Do not copy a running daemon’s `cafe.db` by itself: the copy can open normally but silently miss recent changes. Choose a new file in an existing directory outside `CAFE_HOME` or under its `backups` directory. On macOS and Linux, the filesystem must support private file permissions and hard links. The backup opens on its own. Attachments, configuration, Connector state and keys are separate Home files. [Backup details](../superpowers/specs/2026-12-12-cafe-online-backup-design.md)

### Update or roll back

`cafe update apply --file <release.tgz>` (or `--version <x>` to download from npm) stages the release under `~/.cafe/releases/<version>`, drains open Orders (`cafe daemon drain`), stops the daemon, backs up the existing local database, atomically switches the `current` symlink, starts the new code and health-checks it. If the new release fails its health check, the updater restarts the previous release when that release can open the database; when the new release has moved the schema past what the previous one reads, nothing is restored automatically: the new release stays current and the report names the pre-update copy. The schema only moves forward: every daemon start brings the database to its release's schema. `cafe update status` / `check` / `rollback` report and control this; For a local tarball, provide `--sha256` to verify its checksum; if omitted, the updater warns that no SHA-256 was checked. Upgrades are CLI-only by design — an Order or the Web UI cannot trigger one. `update apply`, `update rollback`, `connector install` and `connector remove` share `maintenance-lock.db` for the same Cafe Home. A legacy `update.lock` causes `legacy_update_lock`. Confirm all maintenance processes have exited before removing that marker. See [`docs/specs/v4-2-update-rollback.md`](../specs/v4-2-update-rollback.md).

Update and rollback operate on this machine. Select the Home with `CAFE_HOME`; the updater uses its configured fixed port. If `CAFE_DAEMON` points elsewhere, the command refuses to proceed. If it reports `update_writer_unconfirmed`, check that Home's running process and service job before retrying. Do not change the target address to bypass the check.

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

Commands that need a daemon (`cafe ask`, `cafe agents`, an editor's cafe extension) start one when none is running and say so on stderr, but never after `cafe daemon stop`: then they say the daemon is stopped and point at `cafe daemon start`. The stop holds until a person starts cafe again (`cafe daemon start` / `restart`, `cafe barista start`, `cafe web`), or the next login when autostart is installed. `cafe daemon stop` / `restart` only act on the daemon of *this* `CAFE_HOME`: the daemon reports an id of its home in `/api/health`, and a daemon that belongs to another home (or a `CAFE_HOME` with no `config.yml`) is refused instead of being shut down. Read-only commands no longer create `config.yml` in an empty `CAFE_HOME`; `cafe daemon start` (or `cafe config set`) does. With `--json`, every error, including a misspelt command, is one JSON object on stdout (`{"error","message","next"?,"suggestions"?}`; `next` is the step to take) with exit code 1.

`GET /api/health` also returns `startedAt` and scoped metrics: `*SinceStart` counters reset when the daemon restarts (`eventsSinceStart`, `appendBytesSinceStart`, `metaWritesSinceStart`, `metaBytesSinceStart`), `*Total` are what the database holds (`threadsTotal`, `indexedEventsTotal`), `last*` time the most recent operation (`lastSnapshotMs`, `lastSearchMs`); `subscribedThreads` counts live thread subscriptions. The whole-table event-authority counters (`eventAuthority`) moved to `GET /api/metrics` (loopback or the daemon token), so a 100 ms liveness poll does not run them.

Network page → **Test connection** names the cause (connection refused, host not found, timeout, token, certificate) instead of "fetch failed"; saving an address the hub cannot reach says so, and the other machines keep the last address that worked. A machine whose own link to the hub is up is reported online even when the hub cannot dial its address; the result names that address, which only matters for direct links while the hub is offline. On a TLS network addresses are shown as `wss://…` (a plaintext address remembered from before TLS is not used).

Logs: `~/.cafe/daemon.log` (timestamped, capped at 16 MB with one `daemon.log.1`), `~/.cafe/daemon.stdout.log` (raw startup output), `~/.cafe/logs/barista-*.log`; a read-only mirror of each Thread in `~/.cafe/sessions/<date>/<threadId>.jsonl`.

`POST /api/baristas` only starts `pi`, `omp`, `codex` or `claude`; it no longer accepts an arbitrary executable or argv.

## Upgrading across protocol versions

> These instructions describe the source revision of this guide. If you installed from npm, use the instructions for your installed release.

This revision uses protocol 10. Every machine of a network runs the same cafe release: a daemon refuses a connection on another protocol (another machine, a CLI, a Web tab, or an agent session that loaded an older extension), and nothing is negotiated within a protocol. The daemon brings the database to schema 14 when it starts. A machine that joined a hub with an invitation runs its hub's release: upgrading the network means upgrading the hub, then one command on each of the other machines.

1. **Back up each Home**: `cafe daemon backup` (it writes `<CAFE_HOME>/backups/<version>-<time>.db`, never over an existing file; `--to <file>` chooses another place). The daemon may keep running.
2. **Upgrade the hub**: install the new release (`npm install -g @blrbiran/cafe`, or `git pull && npm ci` in a checkout), then run any `cafe` command at its terminal. The CLI runs the installed files, so the first command it sees on the old daemon restarts that daemon on the new release (it says so on stderr) and carries on. A script, `--json` or an agent's shell gets `protocol_mismatch` with `next: … cafe daemon restart` instead. If the restarted daemon still speaks the old protocol, this Home's autostart job runs another installation: run `cafe daemon install` from the cafe you want it to run.
3. **On every other machine** (it joined over an encrypted network): `cafe update follow`. It fetches the release the hub runs over the authenticated link (the network's CA and the hub's pinned identity, with this machine's own certificate), then the updater drains open work, backs up the database, switches to that release, starts it and checks its health; if the new release does not come up, it goes back to the previous one when that one can still open the database. The hub's `cafe doctor` names each machine still on another release and this step. From then on every `cafe` on that machine, its autostart job and its terminal pi/omp sessions run the hub's release. Over ssh, run it in tmux or under `nohup`, so a dropped connection does not stop it halfway. On a plaintext network, install the same release there by hand instead.
4. **Restart** the Pi, oh-my-pi and Claude Code sessions that use Cafe (each loaded the old extension), restart Connectors and reload Web tabs. `cafe daemon status` shows the schema and the connected machines.

A machine still on protocol 9 or older cannot run `cafe update follow` yet: install the new release on it by hand once. Windows is not supported.

`cafe update apply --file <tgz>` / `--version <x>` installs a release of the *same* protocol on this machine (see Update or roll back); it never crosses a protocol change.

### Recover after an incompatible upgrade

`cafe update rollback` checks database compatibility before switching binaries. A downgrade does not reverse a database migration. Before the new release accepts any writes, you can stop it and restore its verified pre-upgrade database into the same Home with the original operator key. Once it accepts writes, use a forward fix to preserve them. A release opens at most its own schema, so the updater refuses a downgrade to one that cannot open the database instead of starting a release that cannot run (a release with ceiling 14 can still roll back to another 14). See the [updater specification](../specs/v4-2-update-rollback.md) and the design records for [protocol 5](../superpowers/specs/2026-12-09-cafe-log-shipping-v16-design.md), [protocol 6](../superpowers/specs/2026-12-10-cafe-architecture-master-plan-v17-design.md) and [protocol 7](../superpowers/specs/2026-12-10-cafe-architecture-master-plan-v18-design.md).
