# Stable team directory identity (#335)

Status: draft, 2026-12-12. A spike is required before implementation. This document defines a design and its evidence rules; it does not authorize a plan, a migration, or a code change. Protocol 7, business schema 12. Round 117 made skipped restores and stale grants diagnosable; it did not make filesystem identity stable.

## Why the current identity fails

Three persisted team records use the raw boot device number plus inode as their identity:

- a write scope (`captureWriteScope()` in `packages/daemon/src/teams/write-scope.ts`) records `${dev}:${ino}` for the member directory and every ancestor;
- an external path grant (`PathGrant` in `packages/daemon/src/team-paths.ts`) records `dev` and `ino`;
- a TUI reservation (`RosterWriteScope` in `packages/daemon/src/supervisor.ts`) records the same ancestor string.

The supervisor's launch hash also includes the member directory's `dev` and `ino` (`supervisor.ts`, `launchHash()`). The process-facing `memberLaunchHash()` in `packages/protocol/src/cafeFile.ts` does not.

On macOS APFS, the external ledger observed a machine restart where the path and inode stayed the same while `st_dev` changed. That one change produced four failures at once:

- an ordinary `team start` reported the member's own old TUI reservation as an overlapping terminal;
- an existing path grant became stale although its target directory had not moved;
- the launch hash changed, so the next `team sync` treated every headless member as an edited roster;
- the stale reservation could not be released because the conflict was raised before the reservation was marked stale.

Round 117 added structured restore failures, actionable `next:` text, and release/trust commands. It did not remove the `dev` dependency, so the ledger's criteria 1 and 4 (automatic `team start` and an empty `sync --dry-run restarted` list after a reboot) remain open.

## Identity model

A persisted directory identity is a local record about one directory object. A path is an anchor for lookup and display, never the authority. The record has:

- `anchor`: the canonical realpath used to find the directory; compared exactly for grants and committed scopes.
- `volume`: a stable volume identity, not the boot device number.
- `fileId`: the filesystem's directory inode/file ID.
- `birthtime`: the directory birth time in nanoseconds only when the platform exposes a trustworthy value.
- `evidenceClass`: which platform source produced `volume`/`birthtime`, and whether that exact composite has been verified across reboot.
- `observationEpoch`: the daemon boot, mount fingerprint, and expiry under which the record was last confirmed.
- `continuity`: whether Cafe observed the path continuously, or observed absence/unreadability at any point.
- `formatVersion`: the local record version, for migration and rollback.

### Precedence table

The comparison is evaluated in this order. The first matching row wins.

| Order | Evidence | Outcome | Effect |
|---|---|---|---|
| 1 | Observed absence during the verification window: `ENOENT`/`ENOTDIR`, or a positive unlink/rename witness | `replaced` | Never revive the old record if the path later reappears with the old IDs. Keep the old record for audit only. |
| 2 | Positive stable-identity difference: different volume, file ID, trustworthy birth time, or an unaccepted anchor change | `replaced` | Authorization and reservations do not follow the new directory. An explicit operator action is required. |
| 3 | Unverifiable evidence: permission/read error, unknown volume source, ambiguous alias, untrusted platform composite, or an observed continuity gap | `uncertain` | Never auto-refresh, auto-revoke, or auto-release. Keep the old record; report the gap and a safe inspection/retry path. |
| 4 | Trusted composite match: stable volume + file ID + trustworthy birth time, on a platform whose exact composite has been verified across reboot, with no continuity gap and the same anchor | `same` | The committed record may be reused across daemon or machine restart. No permission is refreshed. |
| 5 | Unknown filesystem, but an explicit operator confirmation for the current observation epoch that has not expired | `confirmed-for-epoch` | Treated as `same` only for that boot/mount epoch. It expires on reboot, remount, daemon-epoch change, or the stored expiry. It is not a permanent identity and cannot be cited after expiry. |
| 6 | Legacy record with no stable evidence, and the legacy identity still matches on the same observation epoch | `legacy-same-for-epoch` | Usable only for same-boot continuation. It is never `same` across a restart. A legacy mismatch becomes `uncertain`, not auto-adopted. |

A platform observation is not a cross-platform contract. The APFS composite is not `same` merely because the source appears capable: it becomes trusted only after the exact composite has passed the cross-reboot platform test. Until then the outcome is `uncertain`. Unknown filesystems never receive `same`; they receive step 5 only.

`uncertain` is a first-class result, not a synonym for `replaced` and not a license to refresh. `observed absence` is positive replacement evidence even if the same inode later reappears.

### Rejecting weaker identities

| Identity | Why it is insufficient |
|---|---|
| realpath only | A directory can be removed and replaced at the same path; the new object resolves to the same string. |
| `dev:ino` | `dev` is a boot-time device number (the observed macOS failure); an inode can be reused after deletion. |
| inode only | Inodes are scoped to a filesystem and can be reused across filesystems or after recreation. |
| volume + inode only | This survives a reboot, but an inode can be reused after a delete/recreate cycle. A trustworthy birth time or a continuity witness is still needed. |
| birth time only | Some filesystems return no birth time, some return a coarse value, and copies/restores can carry it. |
| a bare platform observation | Source inspection or one machine's result does not prove the composite survives a reboot on the supported platforms. |

### Volume evidence

One adapter exposes:

```text
VolumeEvidence =
  | { kind: "uuid"; value: string; source: string }
  | { kind: "mount-anchor"; value: string; source: string }
  | { kind: "unknown"; reason: string }
```

Candidate sources, all to be verified by the spike:

- **macOS APFS/HFS+.** The ledger measured that `st_dev` changes across reboot while the path and inode do not. A volume UUID plus APFS file ID and birth time is the candidate composite. Do not call an external command for every `stat`; cache by mount and revalidate on a mount or evidence change.
- **Linux ext4/XFS.** A filesystem UUID from verified mount/device metadata is preferred. `statx` birth time and mount-root file IDs are candidates. Device numbers are not stable under mount-order changes, device renumbering, or some container setups.
- **Windows NTFS.** Volume serial plus file ID is a candidate. It is not promised until platform tests exist.
- **Network filesystems, overlay filesystems, container bind mappings, and filesystems whose birth time is synthetic or absent.** `unknown`.
- **Bind mounts and aliases.** The same object can appear at two paths. Identity may match, but the anchor difference is still an authorization event because grants and scopes are anchored to a declared path.
- **Clone/duplicate volumes.** If a clone or duplicate mount can share volume identity, file ID, or birth time, the composite is not unique. Return `uncertain`; test this explicitly.

### Replacement proof and continuity

Positive replacement evidence is any of:

- observed absence (`ENOENT`/`ENOTDIR`) or an observed unlink/rename of the path;
- a different stable volume identity;
- a different file ID on the same volume;
- a different trustworthy birth time;
- a path/anchor change that the operator has not accepted as an alias.

If Cafe observed the directory absent, unreadable, or replaced, a later observation of the old IDs is not proof of the old object. The record stays `uncertain` or `replaced` until an explicit operator action establishes a new identity. This is the replacement proof that raw inode reuse lacks.

Cafe does not write a marker file into the operator's working directory to prove identity. A marker outside the directory cannot prove which object is at the path, and writing into a user checkout is not acceptable for an identity check.

## Observation epochs and explicit confirmation

A boot ID alone is not enough: a remount, a container re-bind, or a clone can change what an identity means without a reboot. An observation epoch is the tuple of:

- daemon process boot/instance;
- a bounded mount-table fingerprint for the relevant filesystem;
- the adapter source/version used to compute volume evidence;
- an expiry timestamp.

An explicit confirmation for an unknown filesystem is stored with that tuple and the confirmed anchor/identity. It is invalidated by any boot, mount, adapter-source, or anchor change, and by its expiry. It never renews itself. A daemon restart must not silently extend it.

A trusted composite (step 4) does not need a per-boot confirmation once the platform test has passed, but it still uses the epoch to detect remounts and to invalidate stale cached evidence. A remount or a duplicate/clone volume that reproduces the same composite is `uncertain`, not `same`; the composite must be unique to the object, not merely equal.

An explicit confirmation for an unknown filesystem annotates the effective record for that epoch; it does not create a new grant generation and does not authorize a changed anchor. When the epoch, mount, adapter source, or expiry no longer matches, the record returns to `uncertain`. Confirmation is never renewed silently.

## Launch hash and authorization are separate decisions

The current `supervisor.launchHash()` mixes two questions:

- "Did the launch configuration change?" (agent, binary, model, mode, directory path, access, environment)
- "Is this the same authorized directory object?" (boot device, inode)

Those questions have different remedies. A launch-setting change is applied by `cafe team sync` and may restart a worker. A directory-identity mismatch is an authorization event: the new directory does not inherit a grant, reservation, or committed write scope.

The design separates them:

- `launchHash` covers launch configuration only. It does not include `dev`, `ino`, volume evidence, or birth time. It may keep the canonical path because a path change is a launch input.
- `memberLaunchHash()` already has a different key set and follows the same rule: no boot device number and no authorization state.
- Directory identity is checked by the write-scope, path-grant, and TUI-reservation paths. A changed identity raises a directory-identity event, not "launch settings changed" or "the roster was edited".
- An explicit `team sync` may commit a new identity after validation. The resulting stop/restart is caused by the explicit identity commit, not by a hash difference.

A read-only member has a launch cwd but no write authorization. Removing identity from the launch hash means a same-path replacement is no longer a restart trigger for that member. If the product wants to bind a read-only cwd to a directory object, it must do so with the same identity check at sync/restore and report an identity event; it must not encode identity in the hash. This draft requires the separate identity check for authorization-bearing paths and leaves the read-only binding as an open decision.

Neither a launch-hash match nor a launch-hash mismatch is directory evidence. A hash match must not authorize a write scope, grant, or reservation, and a hash mismatch must not be reported as a replaced directory. Sync, start, retry, and dry-run use the live/applied/intent evidence rules below, not the hash.

## Live, applied, and intent evidence

The existing sync/start/retry/dry-run paths cannot rely on a launch hash for directory safety. They must carry three explicitly different evidence sources:

| Source | Meaning | Used by |
|---|---|---|
| `live` | A current observation in this process: realpath, volume evidence, file ID, birth time, absence/error, epoch. | Every preflight; after drain; before commit; before a retry/start. |
| `applied` | The evidence committed with the saved sync state, write scope, active grant, or TUI reservation that authorized the running worker. | `team start` of a running/committed member; ordinary restore; retry; revocation checks. |
| `intent` | The target/anchor evidence captured when a multi-phase operation began (sync stop/commit, relocation, safety stop), stored with the intent record. | Commit and replay after drain or daemon restart. |

Rules:

1. **Start and ordinary restore** compare `live` with `applied`. They never refresh `applied`. A mismatch is reported as replacement/uncertainty; an ordinary start never commits a new identity.
2. **Sync preflight** captures `intent` before stopping anything. It validates the complete target (paths, scopes, grants, reservations) before the stop.
3. **Post-drain recheck.** After affected groups are confirmed gone and before any commit or start, re-capture `live` and compare it with `intent`. If it changed, became uncertain, or the anchor reappeared with different evidence, abort the commit, keep the held/intent state, and report. A pre-drain observation alone is not evidence for a post-drain commit.
4. **Replay.** When `restore()` replays an interrupted intent after a daemon restart, it re-captures `live` and compares it with the saved `intent`. It must not complete the commit from the pre-restart observation, and it must not re-read a possibly edited roster as if it were the intent. Mismatch or uncertainty leaves the roster fenced/held with a diagnostic.
5. **Dry run** may report a predicted comparison of `live` vs `applied`/`intent`, but it does not commit, drain, refresh, or claim that a future live observation will match. Its output names the evidence and the epoch.
6. **Retry** after a crash uses the `applied` evidence and the pinned launch plan; it does not re-resolve current files, grants, or declarations and then treat the result as authorized. A pending explicit change waits for `team sync`.
7. **Hold through process exit.** Applied/intent evidence and the affected scope/reservation records stay held until every affected process group is confirmed exited, not merely until a stop signal. While a group may still act, no new start may claim its authorization, and no release may be reused. This includes read-only groups (see below).

`planTeamSync` must therefore report identity evidence and the epoch, not a bare restart list. A dry-run `restarted` entry caused only by a `dev` change is a bug. If the evidence is uncertain, dry-run says so; it does not predict success.

## Consumer behavior

### Committed write scopes

`captureWriteScope()` records a stable identity for the member directory and each ancestor that matters for overlap. The legacy `${dev}:${ino}` ancestor list remains only as a legacy projection.

- `sameWriteDirectory()` compares anchor plus stable identity, not `ancestors[0]` strings.
- A `replaced` or `uncertain` result does not replace the committed scope. `preserveCommittedWriterIdentity` keeps refusing the start and reports the reason.
- An ordinary restore or `team start` never refreshes committed identity. Only an explicit `team sync`, after the operator verifies the path and roster, may commit a new one.
- `writeScopesOverlap()` keeps path containment as the fail-closed base. Stable ancestor identities may prove that two paths are the same object (for example, a bind/alias); if the evidence is unknown, do not claim sameness. A false conflict is safer than a missed overlap.
- Saved scopes are compared against saved scopes, not only against the current file. An alias can overlap a saved scope whose anchor differs; if alias evidence is unknown, treat it as overlapping. A saved scope whose directory has been replaced does not retain authorization.
- A directory removed and recreated at the same path must not keep write authorization merely because the path is unchanged.

### External path grants: one effective generation

A grant stores the stable identity plus a generation and a supersession state.

- For one key (canonical roster root + team + member + canonical target anchor), at most one grant is effective. `team trust-path` creates generation N+1 and permanently supersedes the previous effective generation. A superseded generation can never become effective again, including after a reboot, a dev change, a stale revalidation, or a rollback.
- `validateMemberPath()` distinguishes "no effective grant", "effective grant superseded/replaced", and "grant cannot be verified". All give an executable `cafe team trust-path` next step; the middle one names the positive evidence.
- A dev-only change with no stable volume evidence is `uncertain`. The existing effective grant stays in place but is not used until explicitly re-trusted.
- Exact target matching remains required. A different realpath does not inherit a grant even if it resolves to the same file ID.
- `team trust-path`, `team revoke-path`, `team sync`, `team start`, and the restore replay serialize per roster/member key. A revoke/retrust that races a sync must cause the sync to recheck the effective generation after drain and abort or retry before commit. No operation may act on a generation it read before the interleaving.
- Revocation is permanent supersession, not a temporary state that a later start can ignore. A revoked-pending grant may be held until its worker group exits, but it never becomes effective again.

### TUI reservations and launch eligibility

A reservation has an identity, a generation, and a stored launch-eligibility record.

- After a restart with a trusted `same` result, the old reservation is found and reused. The member no longer overlaps its own reservation.
- A `replaced` or missing directory gets the existing `directory_identity_changed`/`directory_missing` release reason. A terminal that is still open still blocks; the operator must close it and use `cafe team release-tui <id> --closed`.
- An `uncertain` directory does not auto-release, auto-replace, or silently create a second reservation. It is listed with an identity-uncertain reason and the same explicit inspection/release path.
- No start path creates a new reservation before the old one is classified, so the self-conflict cannot recur.
- **Release invalidates old launch eligibility.** Releasing a reservation bumps its generation and invalidates the saved terminal launch eligibility for that member/roster (the equivalent of the existing `team-tui-launches` eligibility). A terminal that reconnects with the old eligibility is rejected and must reopen its session. Release is not just "remove one row".
- **Commit revalidates, including reappearance.** Before a sync/start commit, re-read the reservation generation and `live` identity. If the directory disappeared and then reappeared with the old IDs after release, the old generation stays invalid; the commit must not revive it. If a new reservation is created, it gets a new generation and is validated against the post-drain evidence.

### Read-only workers across restart

Read-only workers do not hold a write scope, but they still have a cwd and a process group. An identity transition must not start a replacement while the old read-only group may still be alive.

- Persist enough evidence (pid plus process start time, or an equivalent verified group identity) for every supervised worker that can outlive a daemon restart, not only writers.
- On restore, verify absence of the old group before starting a replacement. If verification is unavailable, fail closed: report the wait/uncertainty and do not start a duplicate.
- Identity transitions hold until all affected groups, read-only and write, are confirmed exited. This is part of "hold through process exit", not a writer-only rule.

### Local status

`team status`, `doctor`, and their `--json` output report the identity outcome, evidence class, epoch, and affected member/blocker, using the existing local-only `/api/team-rosters` projection. Raw filesystem errors stay in the daemon log. Paths and identity evidence do not propagate to replicated rosters or Web team endpoints.

Wording contract:

- `replaced`: "the directory at this path is a different directory" and the explicit re-trust/sync step.
- `uncertain`: "Cafe cannot verify that this is the committed directory" and the inspection/re-trust step.
- `confirmed-for-epoch`: state the expiry/epoch; never present it as a permanent identity.
- Never call any of these "the roster was edited" or "launch settings changed".

The exact local failure-code spelling is an implementation detail. Uncertainty must be distinct from positive replacement; reusing one code for both would mislead the operator.

## Migration and rollback

Stored records exist on machines that have been rebooted. A migration must not turn the upgrade itself into a mass restart or a mass re-trust.

- New fields are additive. Keep legacy `dev`/`ino` and ancestor strings only as a safe projection. New code writes the stable identity and the legacy projection together.
- **Legacy cohorts.** Records without stable evidence are read as a legacy cohort. Enrich one only when the current observation already matches the legacy identity on the same observation epoch. A changed `dev` on a legacy record is not proof of the same object; leave it `uncertain` and show the explicit recovery path. Never auto-adopt a new device number.
- Add a launch-hash version to saved team state. Version 1 is the current `dev`-inclusive hash; version 2 is configuration-only. On upgrade, an unchanged saved spec re-baselines to version 2 without restarting members. A real roster/settings change still goes through normal sync.
- **Old-reader fail-closed rollback.** Use a local record format version. New records must not leave a legacy projection that an older binary would silently accept when the identity is replaced or uncertain. On rollback, an older reader must fail closed rather than reinterpret the new record as an authorized scope/grant. If a truthful legacy projection exists for same-boot continuation, it may remain; otherwise omit or neutralize it so the old reader refuses. Test rollback explicitly.
- Rollback to a binary that still uses `dev` will fail after a reboot in the old way. That is the known bug, not a reason to hide the new evidence. A same-boot rollback is compatible.
- This design requires no protocol 7 or business schema 12 change. No replicated `TeamMember` field and no new wire message is introduced.

## Verification and acceptance

The spike must produce isolated tests that do not depend on a real reboot, plus platform evidence where a `same` claim is made.

Core cases:

- precedence: `same`, changed volume, changed file ID, changed birth time, observed absence then reappearance with old IDs, unreadable/unknown volume, continuity gap, legacy cohort, `confirmed-for-epoch` expiry;
- clone/duplicate volume: a clone shares IDs/birth time; a duplicate mount exposes the same volume; neither may produce `same` without a unique, verified composite;
- remount: new mount instance under the same boot; trusted composite revalidates or becomes `uncertain`; unknown filesystem confirmation is invalidated;
- alias/bind: same object at two anchors; authorization/anchor event; saved-scope overlap with unknown alias evidence must fail closed;
- simulation of the ledger's "path and inode unchanged, `dev` changed" restart: `team start` succeeds only with valid evidence; no self-overlap; no mass restart; no permission record rewritten;
- post-drain commit: change the directory after the stop but before commit; commit aborts/keeps intent; replay after restart revalidates and does not commit from stale evidence;
- retry/restore: edited files/declarations after the applied plan; retry uses `applied`, not live re-resolution;
- grants: two trusts produce one effective generation; old generation is permanently superseded; revoke/retrust racing sync causes a recheck and abort/retry; rollback cannot revive a superseded grant;
- TUI: release invalidates launch eligibility; old terminal reconnect is rejected; directory disappearance/reappearance after release cannot revive the old reservation; commit revalidates generation and live evidence;
- read-only: a read-only group survives a daemon restart; replacement start does not duplicate it; absence verification failure fails closed;
- launch hash: unchanged across a simulated `dev` change and the v1→v2 migration; changed on a real agent/model/access/path/environment edit; no restart solely from the hash-version migration;
- old-reader rollback: an older reader fails closed on replaced/uncertain records and does not reuse a neutralized legacy projection;
- regressions: #288 separate git worktree, #290 write observer, #298 restore, #301 drift, #307 roster equality, and normal same-`dev` restarts.

Platform evidence is a release gate, not a substitute for the isolated tests:

- macOS APFS: the exact composite (volume UUID + file ID + birth time) must be verified across a real reboot before it is trusted. One observed machine result is not enough.
- Linux ext4/XFS: repeat across mount/device renumbering and a real reboot if the adapter is offered there.
- Unsupported/unknown filesystems: verify the explicit per-epoch confirmation path and expiry; do not claim stable identity.
- The external ledger's physical-reboot criterion remains open until this evidence exists.

## Open decisions

- Which platform volume source is trustworthy enough for the first release, and which platforms ship as `uncertain` only.
- Whether a trustworthy birth time is required for `same`, or a continuity witness can substitute on some filesystems.
- The exact observation-epoch fingerprint and expiry for unknown filesystems.
- Whether to expose an operator inspection command for stored identity evidence, or keep it in `team status`/`doctor`.
- Whether a read-only member's cwd is bound to a directory identity, or only to its canonical path; if bound, whether a same-path replacement should block/restart it as an identity event.
- How to represent a neutralized legacy projection for old-reader fail-closed rollback without breaking same-boot rollback.
