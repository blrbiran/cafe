# Plan: the daemon updates itself in place (#27 A2)

Spec: `docs/superpowers/specs/2026-12-21-cafe-in-place-handover-design.md` (rev.2). Branch `round-172`. Each task: a failing test first, then the code, then the related tests; one commit per phase.

## Phase 1 — which release runs; releases on a Home

1. `preferRelease(candidate, own, { builds })` in `packages/protocol/src/version.ts` + `tests/update-check.test.ts` (no loop, builds only when asked).
2. `packages/daemon/src/release/state.ts`: paths (`releases/`, `current`, `update.json`, `backups/<v>-pre-update`), `readUpdateState`/`writeUpdateState` (atomic via `proc/atomic.ts`), `trial`, `followed`, `hold`, `logEntry`, `switchCurrent`, `currentTarget`, `backUpDatabase`, `diskSchema`. CLI `update.ts` imports them (no behaviour change yet).
3. Launcher rules 1–3 in `packages/cli/src/launch.ts` (`tests/launch.test.ts`): trial with own PID and `cafe.handover: 1`; `lastGood` + `preferRelease(…, { builds: followed === current })`; install.
4. `scripts/build-release.mjs`: `cafe.handover: 1` in the release's `package.json`; the dev `package.json` too (a checkout launcher reads it).
5. `packages/daemon/src/release/stage.ts`: async staging (from a file, checksum, unpack, identity, probes with `execFile`), reuse of a staged identity, preflight (`cafe.handover`, schema ≥ disk, protocol, `engines.node`), `collectReleases` (keep current/lastGood/previousGood, their backups). Tests: `tests/release-stage.test.ts`.

## Phase 2 — handover and trial

6. `acquireLock` accepts its own PID (`tests/daemon-writer-lease.test.ts` or a new case).
7. `packages/daemon/src/release/handover.ts`: `HandoverGuard` (in-progress state replacing `UpdateMaintenance`'s hooks: drain, isDraining, rotation, shutdown cancels), `runHandover(…)` steps 1–7 with injectable `execve`, `stop`, `backup`. Tests with a fake daemon.
8. `packages/daemon/src/release/trial.ts`: `decideTrial(state, pid, version)` (pure: trial | recover-handover | recover-running | recover-networked | none), `recover(…)` (restore when allowed, hold, log), `promote(…)`. Tests (pure + temp Home).
9. Wire into `runDaemon`/`daemon run`: lease-or-exit for a trial; deadline; self snapshot check; networked phase from the first Host link; promote then refresh plugin/hook/links; failure → stop, recover, `execve` same argv. `tests/handover-exec.test.ts`: a real process execs and keeps PID/lease/port.

## Phase 3 — the child follows by itself

10. Move the hub client (`hubConnection`, `hubGet`, `readHubRelease`, fetch) into `packages/daemon/src/release/hub-client.ts`, using the daemon's TLS material and pinned root identity.
11. `packages/daemon/src/release/follow.ts`: `FollowController` (check on handshake / protocol refusal; policy: immediate vs quiet = no open owned Order and no busy local agent; backoff 1→30 min; hold; single check). Tests with fake clock and fake hub.
12. Hub: `ReleaseArtifact` shares one fingerprint run for 10 s.
13. `/api/health` `update` block; `cafe daemon status` line; doctor warning; local agent refusal text on `protocol_mismatch` + "N terminal sessions run an older cafe".

## Phase 4 — commands

14. `POST /api/update/{follow,apply,rollback}` (operator), 202 then the handover; CLI waits for the outcome. `cafe update follow|apply|rollback|status` rewired; offline rollback (`--restore`). Tests: `tests/update.test.ts` rewritten around the new flow.

## Phase 5 — removals and contract

15. Delete the external updater code, `/api/maintenance/v1|v2`, `UpdateMaintenance` session machinery, `update-maintenance-client.ts` and their tests; keep `OperatorCredentials`.
16. `version.ts` contract comment and `tests/release-contract.test.ts`; `docs/guides/operations*.md` upgrade section; CLI help fixture.

## Phase 6 — gates

17. `scripts/check-hub-follow.ts`: automatic follow (protocol change, same-protocol build after idle), same PID, fallback + hold, rollback not undone, racing restart, manual follow retry.
18. `scripts/check-native-service.ts`: handover under the real job (PID kept, job active, definition byte-identical; failing candidate falls back); CI matrix adds Node 22.19 for that job.
19. Typecheck, full regression, `gate:release`, packed-install walkthrough, independent code review, merge, push, CI, restart the local daemon, handoff.
