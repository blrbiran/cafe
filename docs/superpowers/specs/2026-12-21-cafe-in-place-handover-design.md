# Cafe: the daemon updates itself in place (#27 A2)

Status: rev.3, 2026-12-21 (Round 172), after two independent reviews (§9). Builds on `2026-12-21-cafe-hub-release-follow-design.md` (A1, Round 171), whose §7 listed what A2 had to solve. This spec replaces the A1 updater instead of adding a trigger on top of it.

## 1. Problem

A1 made one command (`cafe update follow`) install the hub's release on a child. A person still has to log in to every child and run it after every hub upgrade, and the hub's protocol changes almost every release. "Upgrade the hub and the network follows" is what a person expects.

A1's updater is a separate CLI process that drains the daemon over HTTP, stops it through the service manager, retargets the service job at `current/bin/cafe.js`, starts it again, polls its health and rolls back. Making the daemon trigger that process runs into problems that come from the shape, not from the need (A1 spec §7):

- **C1.** Under systemd the updater lives in the daemon's cgroup and is killed when it stops the daemon; it would need `systemd-run --user`. Under launchd it must leave the job's process group. Each is a platform path only CI can prove.
- Cross-process coordination: the maintenance lock, drain authorisation, "is this still the daemon I drained", "is any writer left" (`update.ts` ~750 lines, plus `/api/maintenance/v1|v2` and their client, ~700 lines; production never calls that client).
- Every update rewrites the service definition (the source of several #319 rounds).
- A restart through the service manager waits `RestartSec`/`ThrottleInterval` (10 s).
- The daemon already holds the authenticated link to the hub; the CLI builds a second one to fetch the release.

## 2. Decision

**The daemon hands over to the new release in place.** It stages and checks the release while it keeps serving, then shuts down as it does on SIGTERM, except that the last step is `process.execve` of the new release's `bin/cafe.js daemon run <its options>`. The PID stays, so launchd, systemd, a detached daemon and a container all see nothing, and the job is never rewritten. The new release starts as a **trial** and promotes itself to the Home's `current`/`lastGood` once it serves; otherwise it records why and `execve`s the old release's `bin/cafe.js` the same way.

Every update path is this one: the automatic follow, `cafe update follow`, `cafe update apply` and `cafe update rollback`.

Verified before writing (Node 22.23 and 24.22, macOS): after `execve` the PID is the same, the new image takes the SQLite writer lock and binds the same port, and a child process of the old image is still alive (so workers are stopped first, as on shutdown). `process.execve` exists since Node 22.15 (the package requires ≥ 22.19) and is marked experimental. cafe has no native modules; libuv opens descriptors close-on-exec, and stdout/stderr are inherited (correct). Linux is proven on CI (§8).

## 3. Design

### 3.1 Which release runs: the launcher, and one rule

`preferRelease(candidate, own, { builds })` in `@cafe/protocol/version` (pure):

- `candidate.protocol < own.protocol` → no; `candidate.version === own.version` → no;
- `compareVersions(candidate.version, own.version) > 0`, or a newer protocol → yes;
- the same version with another build (`0.2.0+ab12cd34` vs `0.2.0`) → only when `builds` is true.

`builds` is true where the hub decides: the follow trigger (§3.5), and the launcher when `current` is a release this Home **followed** (`update.json` `followed === current`). A hub or a developer checkout that once applied a build is never captured by it: there, only a newer version or protocol wins over the install (review I5).

**The launcher** (`launch.ts`, run by every `bin/cafe.js` before anything else) decides, in order:

1. `update.json` `trial` with `trial.pid === process.pid`, and `releases/<trial.to>` declares `cafe.handover: 1` in its `package.json` → run `releases/<trial.to>/bin/cafe.js` (or this file, if it is that one).
2. `current` is `lastGood` and `preferRelease(current, install, { builds: followed === current })` → run `current`.
3. Otherwise this install.

Rule 1 keeps a trial's own launcher from redirecting it (a rollback to an older release while `current` is newer; review C1). **One exec rule** (rev.3, review N1/N2): a handover always `execve`s `<release>/bin/cafe.js daemon run <options>` of the release it goes to — the trial's `releases/<to>`, or for a fallback the old code's own `bin/cafe.js` (`trial.fromBin`, recorded by the old image: the bin of the code it runs, never its argv, which for a CLI-started daemon names `src/main.ts`). `<options>` are the old process's `daemon run` options (`--root`, `--port`). The fallback's launcher then applies rules 2–3 exactly as at the old daemon's start (`current` did not change during the trial), and collection never removes `current`, `lastGood` or `previousGood`, so `fromBin` exists.

No loop: a follow promotes the hub's release H with `followed = H`, so every start runs H, and `preferRelease(H, H)` is false. A child whose install is newer than its hub runs the install and does not follow (status: "newer than its hub; upgrade the hub").

### 3.2 Releases on a Home (`packages/daemon/src/release/`)

The update code moves from the CLI into the daemon package; the CLI keeps commands and text.

- `state.ts`: `update.json`, written atomically (`proc/atomic.ts`): `current`, `lastGood`, `previousGood`, `log[]` as today, plus `trial`, `followed` (the version promoted by a follow) and `hold: { version, reason: "failed" | "rolled_back", at, error? }` (a hub release automatic follow skips).
- `stage.ts`: today's `stageUpdate`, asynchronous inside the daemon (`execFile`, never `execFileSync`). A release already staged with the same identity is reused.
- **Preflight**, before anything stops: the staged release declares `cafe.handover: 1`; its `schema-version` is at least the database's `user_version`; its protocol is the one asked for (`apply`: this daemon's; follow: the hub's); the running Node satisfies its `engines.node`.
- **Garbage collection** after a promotion: keep `releases/` and `backups/<v>-pre-update` only for `current`, `lastGood` and `previousGood` (a release is ~6 MB; a child of a checkout hub gets a new build per hub change).

### 3.3 The handover (the running daemon)

`Daemon.handover({ to, reason })`, single flight (another is `update_busy`):

1. Refuse with `update_busy` while this Home's maintenance lock is held (a connector install, or an A1 updater on PATH; retried by §3.5's backoff; review I10).
2. Stage and preflight (§3.2). Any failure: nothing stopped; reported, and `hold` set for a follow.
3. Wait for a quiet moment (§3.5 policy). A SIGTERM or `/api/shutdown` meanwhile cancels the handover and stops normally. Then take the maintenance lock (refused → back to waiting, review N3) and hold it until step 6; `execve` releases it.
4. Drain: refuse new Orders, wait up to 30 s for open ones (today's `waitForDrain`); what is still open is re-delivered after the restart, as with `cafe daemon restart`.
5. Run the shutdown sequence (supervisor, daemon, server, log). Keep the **writer lease** until the database files are quiescent, copy them to `backups/<to>-pre-update` (today's `backUpDatabase`), then release it. Keep the **PID marker** `daemon.lock` (§3.6). If a stop was requested during this step, exit instead of continuing.
6. Write `trial = { to, from: <running version>, fromBin, fromSchema: <the highest schema this code opens>, pid, phase: "handover", at, backup }` to `update.json` (the last write; review I3) and `process.execve(process.execPath, [process.execPath, ...process.execArgv, <releases/to>/bin/cafe.js, "daemon", "run", ...options], process.env)`.
7. If `execve` throws: clear `trial` and exit non-zero (the service manager restarts the job; a detached daemon is started by the next command).

### 3.4 The trial (the new release) and recovery

In `daemon run`, before the store opens:

- **This process is the trial** (`trial.pid === process.pid`, `trial.to` is this version): take the writer lease. Failing that, another daemon owns the Home: exit 0 without touching the database or `update.json` (review C2). Set `phase: "running"`, arm a deadline of 60 s, start. Set `phase: "networked"` when the first Host link (uplink or accepted daemon/peer link) completes. **Success**: the daemon started and its own `GET /api/snapshot` over loopback answered 200. **Promote**: `current` → `releases/<to>` (atomic symlink swap), `lastGood = to`, `previousGood` = former `lastGood`, `followed = to` for a follow (else unset), log entry, clear `trial` and `hold`, collect; then refresh the Claude plugin argv, the Codex hook and the Home links (review I8; a non-trial start refreshes them as today).
- **The trial fails** (start throws, or the deadline passes): stop, then the recovery below (it decides with `trial.fromSchema`, the old code's ceiling, not this release's; review N4), clear `trial` (otherwise rule 1 would send the fallback straight back here), then `execve` `trial.fromBin daemon run <options>`.
- **A stop during the trial** (SIGTERM: a person's `cafe daemon stop` or `restart`): `phase: "stopped"`; recovery clears it without a hold (review N7).
- **Recovery**, run by whoever holds the writer lease and finds a `trial` that is not its own live trial:
  - `phase: "handover"` or `"stopped"`: the trial never took the lease (a starter won the race), or a person stopped it. Clear it; nothing is recorded as failed.
  - `phase: "running"` (the trial died or failed before any Host link): if the database's `user_version` is above what this release opens, restore `trial.backup` (only the failed trial's own local writes are lost); set `hold = { to, "failed" }`, log, clear.
  - `phase: "networked"`: peers may already hold events the trial made, so the database is never restored automatically (review I4). If `from` can still open it, fall back and record as above. If not, **recover forward**: T is the only release that opens this database, so it is promoted with `hold = { T, "failed" }` and a doctor warning ("the update to T failed its start check after it joined the network and was kept, because the previous release cannot open the migrated database; `cafe update rollback --restore` goes back to the copy from before it, losing what was written since"). Refusing to start would only make the service manager restart it in a loop (review N4).

A trial that blocks its event loop is not caught by its own deadline (§5). Status shows "updating to T since …" with the next step `cafe daemon restart`; the restart replaces the PID and recovery runs.

### 3.5 When a child follows

The child daemon checks its hub's release after every successful uplink handshake and after the hub refuses it with `protocol_mismatch`. A check is `GET /api/release` on the hub's TLS port with the daemon's TLS material and the pinned hub identity (A1's `hubGet`/`readHubRelease`, moved into the daemon). It is not new protocol: `/api/release` is in the cross-version contract.

- `preferRelease(hub, running, { builds: true })` false, or `hold.version === hub.version`: nothing (status says why).
- True: fetch `/api/release.tgz` (size and SHA-256 checked), hand over (`reason: follow`).

**Policy.**
- **Protocol differs** (the child is refused; nothing crosses the link): hand over now.
- **Same protocol**: wait until this daemon owns no open Order **and** no local agent is `busy` (review I7), checked every 30 s, with no cap: the network works meanwhile, and a long agent task is never cut in half for a build change.
- **Transient failures** (the hub unreachable, a timeout, HTTP 5xx including `release_unavailable` while a checkout hub builds, `update_busy`): retry after 1, 2, 4 … min, at most 30 min. One check at a time; a new handshake does not reset an armed delay.
- **A held release** (`hold`: it failed, or a person rolled back from it; review I6) is skipped. A different hub release, or `cafe update follow`, clears the hold.
- **Cannot follow** (plaintext network, no pinned hub, missing certificate, no `process.execve`): no attempt; status names the step (A1's texts).

**The hub**: `ReleaseArtifact.get()` fingerprints a checkout (git) on every call; with a check per handshake, N children reconnecting after a hub restart would run N fingerprints. Share one fingerprint run and reuse its result for 10 s (review I11). Building is already single-flight (measured: 3 s, 6 MB).

### 3.6 Starters during a handover

`acquireLock` accepts a `daemon.lock` that holds its own PID (only this process's earlier image can have written it, or a stale marker it would take over anyway). The handover keeps the marker, so throughout the handover and the trial's start every starter sees a live holder and waits for it to answer (`startLocalDaemon` already waits 60 s for a live holder; review S15). The writer lease alone has a gap (SQLite descriptors close on exec), which §3.4's lease rule covers.

`restartDaemon` and `cafe daemon stop` during a handover act on the PID as usual; a stop during step 3–5 stops instead of handing over, and a restart after step 6 replaces the trial, whose record recovery clears.

### 3.7 Commands

Mutations go to the daemon (`POST /api/update/{follow,apply,rollback}`, local operator credential). The daemon answers `202 { to }` once the preflight passed (its process is about to be replaced); the CLI waits until `/api/health` reports `to` with no trial, or `update.json` records the failure, and prints what A1 printed.

- `cafe update follow`: one check now; ignores `hold` and the quiet moment.
- `cafe update apply --file … [--sha256]` (and `--version`): the protocol must be this daemon's (unchanged rule).
- `cafe update rollback`: hand over to `previousGood` (or `lastGood` after a refused fallback) when it declares `cafe.handover: 1`, with A1's schema check (`assertReleaseCanOpen`); sets `hold = { the release rolled back from, "rolled_back" }`. **Offline** (no daemon, or a target that predates the handover): hold the writer lease, check the schema, switch `current`/`lastGood`, release, start the daemon. `--restore` also restores the target's pre-update backup (§3.4 networked case).
- `cafe update status`: `update.json` and the daemon's `update` health block.
- A stopped daemon: `follow` and `apply` start it first (as A1's `apply` did), then ask it.
- `cafe daemon drain` / `POST /api/drain` stay.

### 3.8 What a person sees

`/api/health` gains `update: { trial?: { to, since }, waiting?: { to, why }, hold?: { version, reason, at, error? }, hub?: { version, protocolVersion } }`. `cafe daemon status` prints one line when any is set; `cafe doctor` warns on a held failed release and names `cafe update follow`.

**Terminal sessions after an unattended protocol follow** (review I9): a pi/omp/Claude session started before the handover still runs the old extension and is refused. The refusal a local agent client gets on `protocol_mismatch` says "this session runs an older cafe; restart it to load the new one", the extension prints it once, and `cafe daemon status` lists "N terminal sessions run an older cafe; restart them" from the refusals the daemon recorded since it started.

### 3.9 What is removed

- The external updater in `update.ts`: drain over HTTP, stop confirmation, writer witnesses, `startRelease`/job retargeting, health polling, rollback orchestration.
- `/api/maintenance/v1|v2`, `UpdateMaintenance`'s session machinery and `update-maintenance-client.ts`. Its other duties become one "handover in progress" guard on the daemon: `rotateOperatorKey` (refused during a handover), `drain`, `isDraining`, and `/api/shutdown` (cancels a handover before step 6). `OperatorCredentials` stays (review M12).
- The service job is never rewritten by an update.

### 3.10 The cross-version contract (`version.ts`)

- **Added:** an older daemon `execve`s its own argv after writing `update.json` `trial`; a release declaring `cafe.handover: 1` has a launcher honouring `trial` (rule 1) and a `daemon run` honouring §3.4. `update.json` gains `trial`, `followed`, `hold`.
- **Kept** for the first hop from an A1 child: the probes, `/api/health`, `/api/snapshot`, `/api/drain`, `/api/shutdown` with `x-cafe-expected-*`, the job argv `<current>/bin/cafe.js daemon run`. After a handover the PID no longer identifies a release; `x-cafe-expected-pid` keeps meaning "this process", which is what a stop needs (review M13).

## 4. Not done

- Canary or staged roll-out; the hub pushing releases. Windows (no `process.execve`; cafe's service support is launchd and systemd).
- `cafe daemon restart` through `execve` (would drop the 10 s wait); possible later.
- A watchdog for a trial that blocks its event loop.
- Requiring a hub handshake before promotion (review M14, declined): promotion does not wait for the network; whether a failed trial may be restored is decided by its phase (§3.4), and a promoted release the hub refuses is visible in status and undone with `cafe update rollback`.

## 5. Risks

- `process.execve` is experimental: the engine floor is pinned, a test asserts it exists and behaves, and without it automatic follow is off with a status line.
- An automatic restore loses the failed trial's own local writes, only before it joined the network.
- A trial that blocks its event loop needs a person.

## 6. Order of work

1. `preferRelease`, the launcher (rules 1–3), `release/state.ts`, async `stage.ts` with preflight and collection, `cafe.handover` in `build-release`.
2. Handover and trial, `acquireLock` with its own PID, the handover guard replacing `UpdateMaintenance`.
3. The daemon's hub client, trigger, policy, backoff, hold; the hub's shared fingerprint; `/api/health` `update`.
4. Commands over `/api/update/*`; offline rollback; status, doctor, the session refusal text.
5. Deletions (§3.9); the contract and its test.
6. Gates (§7).

## 7. Verification

- **Unit:** `preferRelease` (with and without builds, no loop); launcher rules 1–3 (a rollback target is not redirected to a newer `current`; a checkout with a stale same-version build runs itself); state atomicity; stage reuse and preflight refusals; trial decisions (promote, fail and restore, each recovery phase, lost lease exits untouched); policy (protocol now, same protocol waits for idle and busy agents, backoff, hold, rollback hold); `acquireLock` with its own PID; the handover guard (stop cancels, rotation refused).
- **`execve`** (`tests/handover-exec.test.ts`): a real child process takes the lease and binds a port, `execve`s, and the new image has the same PID, the lease and the port.
- **`scripts/check-hub-follow.ts`** (real releases, two scratch Homes, no service job): the child follows **with no command** when the hub moves to R+1 (protocol change, immediately) and to a same-protocol build (after its agent is idle); same PID; the launcher runs R+1 for the old install; extension link; an answered question; R+2 that cannot start falls back to R+1 by itself and is held; `cafe update rollback` returns to the previous release and is not undone by the next handshake; a `cafe daemon restart` racing a handover leaves one healthy daemon; a manual `cafe update follow` retries the held release.
- **`scripts/check-native-service.ts --real-service`** on CI (macOS launchd, Ubuntu systemd --user; Node 24 and the floor 22.19), never on the owner's Mac: under the real job a handover keeps the PID, the job stays active and its definition is byte-identical; a failing candidate falls back with the job still active.
- Full regression, `gate:release`, a packed-install walkthrough.

## 8. Linux

The same `execve` semantics hold on Linux (POSIX); systemd tracks the unit's main PID, which does not change. Proven by the CI job above, not assumed.

## 9. Review log

**rev.1 → rev.2 (independent review, 2026-12-21).**
- CRITICAL C1 (the target's launcher sent a rollback back to `current`; A1-era targets ignore the trial): the launcher chooses (rule 1), the handover re-executes the same argv, targets must declare `cafe.handover: 1`.
- CRITICAL C2 (recovery could restore under another daemon or record a race as a failure): recovery only with the writer lease; a trial that loses the lease exits untouched; `phase: "handover"` clears without a failure; a stop during the handover cancels it.
- I3 (trial written too early): written last, just before `execve`. I4 (restore unsafe after joining the network): phases; no automatic restore once networked; explicit `--restore`; backups collected. I5 (a build captures a hub or checkout): `builds` only for followed releases. I6 (rollback undone): `hold`. I7 (busy agents): quiet includes busy local agents; the cap dropped. I8 (links refreshed before promotion): after promotion. I9 (terminal sessions): the refusal text and a status line. I10 (A1 updater or connector install concurrently): the maintenance lock. I11 (fingerprint per check): shared for 10 s.
- M12, M13: §3.9, §3.10. M14 declined (§4). S15 adopted (§3.6). S16 adopted (§3.1). T17: Node 22.19 on the native-service job; the listed check-hub-follow cases added, except "an A1 install on PATH next to an A2 daemon", covered by a unit test of the maintenance-lock refusal.

**rev.2 → rev.3 (second review, 2026-12-21).**
- CRITICAL N1 (a CLI-started daemon's argv names `src/main.ts`, so re-executing it skips the launcher and repeats the handover forever) and IMPORTANT N2 (collection could delete the argv's release): one exec rule, `<release>/bin/cafe.js daemon run <options>` of the target, and `trial.fromBin` for the fallback (§3.1).
- N3 (the maintenance lock held through the unbounded quiet wait): checked before, taken after the quiet moment.
- N4 (recovery judged by the wrong release's schema; a fallback looping back into the trial; a networked failure looping under the service manager): `trial.fromSchema`; `trial` cleared before the fallback exec; recover forward.
- N6: §4 reworded. N7: `phase: "stopped"`.
- N5 (a lost-lease trial exits 0 and leaves a managed job inactive) declined: with the PID marker kept (§3.6) no starter can win that race; a non-zero exit would bring back the "already running" restart loop the service job had before #319 B2.
- Tests: a CLI-started detached daemon, three consecutive follows (collection), a networked failure with a migrated schema.

