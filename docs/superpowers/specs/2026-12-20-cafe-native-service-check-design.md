# Native autostart check in CI, and the start failures it exposed (Round 164)

## 1. Problem

Unit tests cover the service transaction with fake `launchctl`/`systemctl` runners. Whether the real
managers behave as those fakes say was checked by hand, with throwaway scripts, in Rounds 121, 126, 128,
132, 134, 135 and 163, and then again by the tester on macOS and Linux. Each round paid for it again, and
a later change to `service.ts`, `service-job.ts` or `groups/daemon.ts` had nothing that would notice a
native regression. The CLI layer of `daemon install` (role note, dry-run first line, `setsRoot`) had no
test at all, because it always uses the production job name.

A probe on 2026-12-20 showed both hosted runners can do it: `macos-latest` loads a per-user LaunchAgent
with `launchctl bootstrap gui/501`, and `ubuntu-latest` runs `systemctl --user` (user manager up, bus at
`/run/user/1001/bus`). The repository is public, so the macOS minutes cost nothing.

## 2. Design

One script, `scripts/check-native-service.ts --real-service`, drives the real CLI
(`node packages/cli/bin/cafe.js daemon …`) with an isolated `CAFE_HOME` (free port, `security.mode:
plaintext`, `discovery: false`). It uses the production job name, because that is what a person gets,
and judges every step by `launchctl print` / `systemctl --user show` plus `/api/health`, never by cafe's
own readback.

Safety: it refuses without `--real-service`, and refuses when `dev.cafe.daemon` / `cafe.service` is
already defined or loaded on the account. It is meant for a CI runner or a throwaway VM (the OrbStack
`round128-native-check`), never the developer's own account. It removes the job, definition and scratch
home in `finally`.

Checks (both platforms unless noted):

1. `install --dry-run --root`: rc 0, first line `# first: set mode: root`, no definition, no job, role unchanged.
2. `install --root`: rc 0, says it is now the Root; the job's PID is the PID that answers Health; `isRoot`; `mode: root`; Linux unit enabled.
3. `kill -9` of that PID: the manager starts a new process that answers Health (the point of autostart).
4. `daemon stop`: stops and stays stopped longer than the restart throttle; the definition stays.
5. `daemon start`: starts through the job (job PID = Health PID).
6. `daemon restart`: a new PID, through the job.
7. `install` again while running: replaced, still Root.
8. `uninstall`: stopped, no definition, no job; a second `uninstall` says it was not installed.
9. macOS: `install --root` with the label disabled in launchd succeeds and says it enabled it again (§3.3). Linux: `install --root` without a user bus refuses, says how to get a user session (§3.1), and leaves the role and definition unchanged.
10. Another HTTP server holds the port on all interfaces (the way the daemon binds): `install` exits non-zero within 30 s with the daemon's own reason, keeps the job, and the job's daemon answers by itself once the port is free.
11. macOS only: `daemon start` loads a job that was booted out by hand; on a disabled label it refuses with `service_job_disabled`, starts nothing, and works again after `launchctl enable`.

Note found on the way: on macOS a program bound only to `127.0.0.1:<port>` does not stop the daemon's
`0.0.0.0` bind, so local clients reach that program instead. Rare (it needs a loopback-only listener on
cafe's port) and not changed here.

CI: a `native-service` job, matrix `macos-latest` / `ubuntu-latest`, Node 24, runs on every push to
`main`, every pull request and `workflow_dispatch` (so a branch can be checked on demand). Linux enables
linger and exports `XDG_RUNTIME_DIR`.

Not covered on purpose: login/reboot autostart, `cafe update` retargeting (needs a release layout),
real models, two machines.

## 3. Product fixes the first native run found

The exploratory run on Ubuntu 24.04 / systemd 255 (OrbStack) passed 1–8 and showed three places where a
person is left without the right next step.

**3.1 No systemd user session, or one this shell does not name (Linux).** `cafe daemon install` from `su`/`sudo -u` or a container prints
`service_job_unknown: the service manager is not readable: Failed to connect to bus: No medium found`
and `next: check CAFE_HOME and the installed service definition`, which is wrong advice. The observation
already knows this case (`standaloneLinux`: standard bus missing, no definition). The refusal keeps its
code and changes nothing, but says: systemd --user is not running for this login; log in as this user
directly, or `sudo loginctl enable-linger <user>`; until then `cafe daemon start` runs the daemon
without autostart. A second shape, found by the CI run and the independent review: on an account with linger (or any
running user manager), `su`/`sudo -u` leave `XDG_RUNTIME_DIR` unset while `/run/user/<uid>/bus` exists;
the right advice there is `export XDG_RUNTIME_DIR=/run/user/<uid>`. The observation now carries
`userBus: "none" | "unset"`, and one function, `serviceJobError`, words every refusal over a job the
command must not touch (install, start, restart, update retarget, locked operations), so `cafe daemon
start` under `su` gets the same advice. The native check runs the CLI without both variables, asserts the
advice that matches the machine, then follows it (only `XDG_RUNTIME_DIR` set) and expects the install to
succeed.

**3.2 The managed daemon could not start.** With the port taken, `install` returned rc 0 with `daemon not
answering yet, see ~/.cafe/daemon.log` (a hard-coded path, wrong for any other `CAFE_HOME`), after 5 s.
`daemon start` and `daemon restart` through a job wait 60 s and then print a generic "not answering".
The daemon has already printed the reason (`cafe: port N is already in use … cafe config set port …`)
into `daemon.stdout.log`, where the job's output goes, and `ensureDaemon` already shows that line for a
manual start (`startupReason`). Design: one helper (`awaitManagedStart` in `context.ts`), used by install, managed start and managed
restart, marks the size of `daemon.stdout.log` before the action, waits for Health, and stops waiting as
soon as a new `cafe: …` line appears after the mark; on failure it says what already happened
("installed …"), the reason, that the job tries again every 10 s by itself (and that `cafe daemon
uninstall` stops the retries), and the real log paths. Install probes the local listener as its ownership
checks do, not a `CAFE_DAEMON` target. `install` then exits non-zero (`daemon_not_started`), because the person asked for a
running daemon, while the job stays installed (it is correct and will start once the cause is fixed).
`startupReason` reads only the tail (up to 64 KiB) after the mark instead of the whole, uncapped
`daemon.stdout.log` on every poll. A reason is final only while no daemon holds this Home's lock: a job
daemon that lost the lease to another starter ("already running") means the winner is coming up, the
same rule the manual path follows; one last Health probe precedes any failure.

**3.3 Disabled launchd label (macOS).** `launchctl disable gui/<uid>/dev.cafe.daemon` (left by an
earlier tool or person) makes `launchctl bootstrap` fail with `5: Input/output error`, measured on this
Mac with a dummy label and on the hosted runner. Today `install` fails with that text plus launchctl's
`Try re-running the command as root`, which is wrong for a per-user job. Design: `cafe daemon install`
is the person explicitly asking for login start, so after every check and right before bootstrap it reads
`launchctl print-disabled` and, only if the label is disabled, runs `launchctl enable`; the output says
`launchd had dev.cafe.daemon disabled; autostart is enabled again`. Like the role in #386 it is not rolled
back (an `enabled` override without a definition does nothing). The runner drops launchctl's
run-as-root line from every error.

`cafe daemon start` is different: it means "run now", not "start at login". When the definition is ours
but the job is not loaded (booted out by hand, or not loaded at login), start bootstraps it (RunAtLoad
starts it) instead of failing on `kickstart` with "Could not find service". When the label is disabled,
start does not override the person's choice: `service_job_disabled` with `next: cafe daemon install
turns autostart back on (or cafe daemon uninstall, then cafe daemon start runs it without autostart)`,
and nothing changes.

**3.4 One restart delay.** `SERVICE_RESTART_SECONDS` (10) is launchd's ThrottleInterval and systemd's
RestartSec (the unit text is unchanged), and the number the §3.2 message states.

## 4. Cost

About 250 lines of script, about 30 lines of workflow, a few minutes of hosted runner time per push.
Native timing can be slow on a busy runner: every wait polls with a deadline (45–60 s), and a failure
prints the daemon log tail.
