# Cafe: the daemon updates itself in place (#27 A2)

Status: rev.1, 2026-12-21 (Round 172). Builds on `2026-12-21-cafe-hub-release-follow-design.md` (A1, Round 171), whose §7 listed what A2 had to solve. This spec replaces the A1 updater instead of adding a trigger on top of it.

## 1. Problem

A1 made one command (`cafe update follow`) install the hub's release on a child. A person still has to log in to every child and run it after every hub upgrade, and the hub's protocol changes almost every release. "Upgrade the hub and the network follows" is what a person expects.

A1's updater is a separate CLI process that drains the daemon over HTTP, stops it through the service manager, retargets the service job at `current/bin/cafe.js`, starts it again, polls its health and rolls back. Making the daemon trigger that process runs into problems that come from the shape, not from the need (A1 spec §7):

- **C1.** Under systemd the updater lives in the daemon's cgroup and is killed when it stops the daemon; it would need `systemd-run --user`. Under launchd it must leave the job's process group. Each is a platform path only CI can prove.
- Cross-process coordination: the maintenance lock, drain authorisation, "is this still the daemon I drained", "is any writer left" (`update.ts` ~750 lines, plus `/api/maintenance/v1|v2` and their client, ~700 lines, of which the client is used only by its test).
- Every update rewrites the service definition (the source of several #319 rounds).
- A restart through the service manager waits `RestartSec`/`ThrottleInterval` (10 s).
- The daemon already holds the authenticated link to the hub; the CLI builds a second one to fetch the release.

## 2. Decision

**The daemon hands over to the new release in place.** It stages and checks the release while it keeps serving, then shuts down as it does on SIGTERM, except that the last step is `process.execve` into the new release's `bin/cafe.js daemon run`. The PID stays, so launchd, systemd, a detached daemon and a container all see nothing; the job is never rewritten. The new release starts as a **trial**: it promotes itself to the Home's `current`/`lastGood` once it serves, and otherwise goes back to the release it came from.

Every update path is this one: the automatic follow, `cafe update follow`, `cafe update apply` and `cafe update rollback` (which hands over to an older staged release).

Verified before writing this (Node 22.23 and 24.22, macOS): after `execve` the PID is the same, the new image takes the SQLite writer lock and binds the same port, and a child process of the old image is still alive (so workers are stopped first, as on shutdown). `process.execve` exists since Node 22.15 (the package requires ≥ 22.19); it is marked experimental. cafe has no native modules, and libuv opens every descriptor close-on-exec. Linux is proven on CI (§8).

## 3. Design

### 3.1 One rule: which release should run

`preferRelease(candidate, own)` in `@cafe/protocol/version` (pure, no I/O), with `{ version, protocol }` on each side:

- `candidate.protocol < own.protocol` → no;
- `candidate.version === own.version` → no;
- `compareVersions(candidate.version, own.version) < 0` → no (never a downgrade);
- otherwise yes: a newer version, a newer protocol, or another build of the same version (`0.2.0+ab12cd34` vs `0.2.0`: the hub decides which build its network runs).

Two places use it, so they cannot disagree:

- **The launcher** (`launch.ts`): run this Home's `current` instead of this install when `current` is `lastGood` and `preferRelease(current, install)`. A1 required a newer protocol; with only that rule, a child that followed a same-protocol hub release would be put back on its install by the next job restart and follow again on every reboot.
- **The follow trigger** (§3.5): follow when `preferRelease(hub, running)`.

No loop: after a follow, `current` is the hub's release H with `preferRelease(H, install)` true, so every start runs H, and `preferRelease(H, H)` is false. A child whose person installed something newer than the hub runs it and does not follow (status says "newer than its hub; upgrade the hub").

### 3.2 Releases on a Home (`packages/daemon/src/release/`)

The update code moves from the CLI into the daemon package; the CLI keeps commands and text.

- `state.ts`: `update.json` as today (`current`, `lastGood`, `previousGood`, `log[]`) plus `trial` (§3.4) and `followFailed: { version, at, error }`. Written atomically (temporary file + rename; today it is a plain overwrite).
- `stage.ts`: today's `stageUpdate`, asynchronous (`execFile`, never `execFileSync` inside the daemon): copy, checksum, unpack, check files and identity, probe `--version`, `protocol-version` and `schema-version` of the staged CLI in a scratch Home, publish into `releases/<version>`. A release already staged with the same identity is reused.
- **Preflight** (new, before anything stops): the staged release's `schema-version` is at least the database's `user_version` (it can open this database), its protocol is the one asked for (`apply`: this daemon's; follow: the hub's), and the Node running the daemon satisfies the release's `engines.node`.
- **Garbage collection**: after a promotion, keep `current`, `lastGood`, `previousGood` and nothing else under `releases/` (a release is ~6 MB, and a child of a hub running from a checkout gets a new build per hub change).

### 3.3 The handover (the running daemon)

`Daemon.handover({ to, reason })`, single flight (a second request is refused with `update_busy`):

1. Stage and preflight (§3.2). Any failure: nothing has stopped; it is reported, and recorded as `followFailed` for a follow.
2. Wait for a quiet moment (§3.5 policy).
3. Write `trial = { to, from, fromArgv, pid, startedAt, backup }` to `update.json`. `fromArgv` is the argv this process was started with (`process.argv.slice(1)`), so a failed trial can start exactly what ran before.
4. Drain: refuse new Orders, wait up to 30 s for open ones (today's `waitForDrain`); what is still open is re-delivered after the restart, as with `cafe daemon restart`.
5. Run the shutdown sequence (supervisor, daemon, server, log), but **keep the writer lease** until the database files are quiescent; copy `cafe.db`/`-wal`/`-shm` to `backups/<to>-pre-update` (today's `backUpDatabase`); then release the PID marker and the lease.
6. `process.execve(process.execPath, [process.execPath, ...process.execArgv, <home>/releases/<to>/bin/cafe.js, ...process.argv.slice(2)], process.env)`.
7. If `execve` throws: `execve` into `fromArgv`; if that throws too, exit non-zero (the service manager restarts the job; a detached daemon is started again by the next command).

Steps 1–2 change nothing; steps 3–7 run without awaiting anything but the drain and shutdown.

### 3.4 The trial (the new release)

At `daemon run`, before the store opens, `trial` in `update.json` decides:

- **`trial.pid === process.pid` and `trial.to` is this release**: this process is the trial. It arms a deadline (60 s from `trial.startedAt`). Success is the daemon started and its own `GET /api/snapshot` over loopback answering 200 (what A1's health check required). Then it promotes: `current` → `releases/<to>` (atomic symlink swap), `lastGood = to`, `previousGood` = the former `lastGood`, log entry `ok`, `trial` and `followFailed` cleared, releases collected.
- **Failure inside the trial** (start throws, deadline passes): shut down, restore the trial's backup if the database's `user_version` is now above what `from` opens (the only writes lost are the failed trial's own, made in under a minute while the network was refused or drained), record `followFailed = { version: to }` and a failed log entry, clear `trial`, `execve` into `trial.fromArgv`.
- **Any other `trial`** (a crash killed the trial; this is the service manager's restart or the next command's start, which run `current`, unchanged during a trial): the same recovery (restore if needed, record, clear), then start normally.

A trial that hangs synchronously (the event loop never returns) is not caught by its own deadline. `cafe daemon status`/`doctor` show "updating to X since …" and the next step `cafe daemon restart`, which stops the PID; the restart runs `current` and the recovery above. The preflight catches the likely causes (an unloadable release, a wrong Node, a schema it cannot open) before anything stops.

### 3.5 When a child follows

The child daemon checks its hub's release:

- after every successful uplink handshake, and
- after the hub refuses it with `protocol_mismatch`.

A check is `GET /api/release` on the hub's TLS port with this Home's certificate and the pinned hub identity (A1's `hubGet`/`readHubRelease`, moved into the daemon, using the daemon's own TLS material). It is not new protocol: `/api/release` is in the cross-version contract.

- `preferRelease(hub, running)` false: nothing (a hub that is older says so in status).
- True: fetch `/api/release.tgz`, check size and SHA-256, hand over (`reason: follow`).

**Policy.**
- **Protocol differs** (the child is refused, nothing crosses the link): hand over now.
- **Same protocol**: the network works; wait until this daemon has no open Order (checked every 30 s), at most 60 min, then hand over. A long agent task is not cut in half for a build change.
- **Transient failures** (the hub unreachable, a timeout, HTTP 5xx including `release_unavailable` while a checkout hub builds): retry after 1, 2, 4 … min, at most 30 min; a new uplink handshake does not reset an armed delay (a refusal loop must not hammer the hub). One check at a time.
- **A release that failed** (stage, preflight, trial): `followFailed` stops automatic retries of that version. A different hub release, or `cafe update follow`, tries again.
- **Cannot follow** (a plaintext network, no pinned hub, missing certificate, `process.execve` unavailable): no automatic attempt; status names the step (A1's texts).

**The hub** needs nothing new. A1's `/api/release` builds a checkout's release on first request (measured: 3 s, 6 MB) and caches it per process.

### 3.6 Commands

All mutations go to the daemon (`POST /api/update/{follow,apply,rollback}`, local operator credential). The daemon answers `202 { to }` once the preflight passed and the handover began (its process is about to be replaced, so it cannot answer the outcome); the CLI then waits for `GET /api/health` to report `to` with no `trial`, or for `update.json` to record the failure, and prints the result A1 printed.

- `cafe update follow`: one check now (ignores `followFailed`, waits for no quiet moment).
- `cafe update apply --file … [--sha256]`: stage from that file; the protocol must be this daemon's (unchanged rule).
- `cafe update rollback`: hand over to `previousGood` (or `lastGood` after a refused fallback), with A1's schema check (`assertReleaseCanOpen`). **Daemon not running**: the one offline path: hold the writer lease, run the schema check, switch `current`/`lastGood`, release, start the daemon. It is the repair path for a daemon that cannot start.
- `cafe update status`: `update.json` plus the running daemon's `update` health block.
- A stopped daemon: `follow` and `apply` start it first (as A1's `apply` did), then ask it.

`cafe daemon drain` and `POST /api/drain` stay (an operator tool, and the contract).

### 3.7 Starters during a handover

Between `execve` and the trial taking the writer lease there is a gap of a second or two in which a command sees no daemon. `maintenanceHeld(home)`, which starters and `cafe daemon restart` already wait on (90 s), is also true while `update.json` has a `trial` whose `pid` is alive and whose `startedAt` is within the trial deadline. One rule, one place.

### 3.8 What a person sees

`/api/health` gains `update: { trial?: { to, since }, waiting?: { to, until }, failed?: { version, at, error }, hub?: { version, protocolVersion } }`. `cafe daemon status` prints one line when any is set ("updating to 0.2.1 since 12:03", "following the hub to 0.2.1 when idle (by 13:03)", "following the hub to 0.2.1 failed: …; next: cafe update follow"). `cafe doctor` turns a failure into a warning with that next step. The log records each step once.

### 3.9 What is removed

- The external updater: drain-over-HTTP from the CLI, stop confirmation, writer-witness checks, `startRelease`/job retargeting, health polling and rollback orchestration in `update.ts`.
- `/api/maintenance/v1|v2`, `UpdateMaintenance`'s session machinery and `update-maintenance-client.ts` (production code never called the client). The operator-key verification it shares (`OperatorCredentials`) stays.
- The service job is never rewritten by an update (A1 §7 S1, solved by not touching it).

### 3.10 The cross-version contract (`version.ts`)

- **Added:** an older daemon `execve`s a newer release's `bin/cafe.js daemon run <its own args>` with the same PID and environment, after writing `update.json` `trial`; the newer release honours that record (§3.4). `update.json` gains `trial` and `followFailed`. `GET /api/health` `update` is informational only.
- **Kept** for the first hop from an A1 child (its updater stages, starts and may stop the newer release): the probes, `/api/health`, `/api/snapshot`, `/api/drain`, `/api/shutdown` with `x-cafe-expected-*`, the job argv `<current>/bin/cafe.js daemon run`.

## 4. Not done

- Canary or staged roll-out; the hub pushing releases.
- Windows (no `process.execve`; cafe's service support is launchd and systemd only).
- `cafe daemon restart` through `execve` (it would also drop the 10 s wait); possible later, separate.
- A watchdog for a trial that blocks its event loop (§3.4).

## 5. Risks

- `process.execve` is experimental. The engine range is pinned, a test asserts it exists and behaves (same PID, lease and port reusable), and a missing function disables automatic follow with a status line instead of failing.
- Restoring a backup automatically (§3.4) loses the failed trial's own writes; it applies only to an unpromoted trial and its own backup.
- A synchronous hang in a trial needs a person (§3.4).

## 6. Order of work

1. `preferRelease`, the launcher rule, `release/state.ts` (atomic, `trial`, `followFailed`), `stage.ts` async + preflight + GC.
2. Handover and trial (`daemon run`), `maintenanceHeld` with the trial.
3. The daemon's hub client, trigger, policy, backoff; `/api/health` `update`.
4. Commands over `/api/update/*`; offline rollback; status, doctor.
5. Deletions (§3.9); the contract and its test.
6. Gates (§7).

## 7. Verification

- **Unit:** `preferRelease` table (including no loop with the launcher); state atomicity; stage reuse and preflight refusals; trial decisions (promote, fail and restore, crash recovery, unrelated trial); policy (protocol now, same protocol waits for idle with a cap, backoff, `followFailed`); `maintenanceHeld` with a live trial.
- **`execve` behaviour** (`tests/handover-exec.test.ts`): a real child process takes the lease, binds a port, `execve`s, and the new image has the same PID, the lease and the port.
- **`scripts/check-hub-follow.ts`** (real releases, two scratch Homes, no service job): the child follows **with no command** after the hub moves to R+1 (protocol change, immediate) and to a same-protocol build (waits for idle); same PID before and after; the launcher runs R+1 for the old install; extension link; an answered question; R+2 that cannot start falls back to R+1 by itself and records `followFailed`; a manual `cafe update follow` retries it.
- **`scripts/check-native-service.ts --real-service`** on CI (macOS launchd, Ubuntu systemd --user), never on the owner's Mac: under the real job, a handover to a staged build keeps the PID, the job stays active and its definition is byte-identical; a failing candidate falls back with the job still active.
- Full regression, `gate:release`, a packed-install walkthrough.
