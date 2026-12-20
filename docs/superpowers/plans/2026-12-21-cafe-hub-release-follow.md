# Plan: a child runs its hub's release, A1 (Round 171, #27)

Spec: [2026-12-21-cafe-hub-release-follow-design.md](../specs/2026-12-21-cafe-hub-release-follow-design.md) rev.2. Branch `round-171`, worktree `../cafe-r171`.

During development, run related tests only. Run the full suite and `gate:release` once before merge. Commit after each task.

Already done on this branch:
- #378 re-measure (no-go)
- P2-1: health reads gated
- P1-1: semver update check
- P2-2: refusal memory and `enrolledBinding()`

## Task 1: protocol 10 and the contract core
- `initialize` reads `protocolVersion` from the raw params before `InitializeParams.parse`, so a changed schema still produces `protocol_mismatch` (daemon.ts).
- `PROTOCOL_VERSION = 10`, with a comment in version.ts listing the cross-version contract (§3.3).
- `cafeHomeOf(env)` moves into `@cafe/protocol`. `cafeHome()` uses it.
- `protocolAdvice` moves into `@cafe/protocol` and gets the new branches (hub newer on TLS → `cafe update follow`; on plaintext → install the hub's version; hub older → upgrade the hub). The daemon's `refusalNext`/`mismatchMessage` and the CLI use it. The machines check wording follows it.
- Tests: protocol-advice (moved), capabilities (a changed-schema hello still gets `protocol_mismatch`), the health-view wording.

## Task 2: maintenance-aware starts (§3.8)
- `maintenanceHeld(home)` in maintenance-lock.ts.
- `startLocalDaemon` waits for maintenance to end (stderr line, up to 90 s, then `daemon_updating`). If the daemon is healthy afterwards, it returns.
- `daemon run` is not changed, because the updater and the job start through it.
- Test: a held lock delays the start, and the start proceeds once the lock is released.

## Task 3: release identity and build (§3.2)
- `build-release.mjs` gets `cafe.protocol`, `--build-id`, `--out`, and a bundle of `dist/launch.js`. The release `bin/cafe.js` calls the launcher.
- `npm run release:build` is unchanged: no stamp.
- Test: build into a scratch dir with `--build-id` and check the stamp, the `cafe.protocol` field and `bin/cafe.js` running `--version`. Mark it a process test if it spawns.

## Task 4: the launcher (§3.5)
- `packages/cli/src/launch.ts` holds `launchTarget`. The checkout's `bin/cafe.js` calls it.
- Tests: `current` absent, unreadable, not `lastGood`, older, equal, newer, or self. Also one spawn test: a fake newer release in `current` with `lastGood` set receives the command.

## Task 5: Home links (§3.6)
- `home-links.ts` holds `refreshHomeLinks`. The daemon calls it at start, next to `refreshClaudePlugin`.
- `extension install` (pi settings entry plus omp install of the directory) and `skill install` link through it.
- Status and doctor compare realpaths.
- Tests: links created and retargeted atomically; the settings entry migrates from an old direct path; the doctor and status rule.

## Task 6: the hub serves its release (§3.4)
- `release-tar.ts`: a deterministic ustar and gzip writer.
- `release-artifact.ts`: pack a release tree (`files` plus package.json), or build a checkout (source fingerprint taken at daemon start, `--build-id --out`, protocol probe), into the cache.
- `server.ts`: `/api/release` and `/api/release.tgz`, served only on TLS through `enrolledBinding` (403 `host_revoked` / `host_auth_required`, 503 `release_unavailable`).
- Tests: tar byte stability and long paths; the pack set; the fingerprint refusal; the route gate.

## Task 7: `cafe update follow` (§3.7)
- `applyUpdate` takes `protocol?`.
- `update-follow.ts` fetches over mTLS, verifying the server like `linkOptions` (CA pin plus Host ID = `rootHostId`), compares, downloads, checks, applies and records.
- Text for 404, 403, 503, older hub, same release, plaintext, and a missing pin.
- `update status` shows the last follow.
- `cafe connect` output gets the consent line.
- Tests: the decision table with a stub hub; the expected-protocol stage check.

## Task 8: docs and help
- The operations guide (en and zh) gets the one-recipe upgrade section and a Windows note.
- `cafe daemon backup --to` becomes optional with a default path.
- The network guide gets the consent note.
- CLI help and `tests/fixtures/cli-command-tree.txt`.

## Task 9: contract test and end-to-end
- `tests/release-contract.test.ts` (§3.3).
- `scripts/check-hub-follow.ts`: R10 and R11 builds, a TLS hub and child, follow, launcher, extension link, ask, and a failing candidate. Add it as a `gate:release` step.

## Task 10: integrate
- Merge `round-171-ux` (the walkthrough fixes from the other agent).
- Full suite, typecheck, `gate:release`.
- Independent code review, then fix what it finds.
- Handoff, merge to main, push, CI, restart the local daemon (backup first: protocol change).
