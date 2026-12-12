# Install transaction and failure compensation (#386)

Status: draft for independent review. Extends [service install preflight and failure recovery](cafe-service-install-recovery.md), whose preview slice has shipped. Baseline `main` at Round 118.

## Observed failures

`installManagedService` (`service.ts:209-227`) runs `inspect → verifyRunning → shutdown →
waitStopped → setRoot() → locked.install()`. It has no compensation.

`locked.install()` (`service-job.ts:492-510`) for launchd does `unloadLaunchd()` (bootout) →
`writeFileSync` → `launchctl bootstrap`. For systemd it writes the unit → `daemon-reload` →
`restart`/`start`/`enable --now`. Any later command can throw after the old job is unloaded, the
definition is replaced, and `mode: root` is already written. The Home is then left with a config
saying Root, a half-installed definition, and possibly no loaded job at all. A later
`cafe daemon start` starts a Root from an inconsistent state.

## Scope of this slice

One behavior: make a failed install leave either the previous state or an explicitly reported,
recoverable state. Cover the cooperating CLI under the existing per-job lock. Do not attempt
cross-UID authorization, crash recovery, or B2.

## Design

Capture before mutating, under the job lock:

- **Config pre-image**: whether `config.yml` existed, its exact bytes and mode, and whether this
  installation wrote a role. Do not synthesize a pre-image for a file that did not exist; a
  missing file is restored by removing only the file this operation created, and only if its
  bytes still equal what this operation wrote (detect a concurrent edit and leave it).
- **Job pre-image**: the manager classification (`owned`/`absent`/`foreign`/`unknown`), exact
  definition bytes, and for Linux `active` and `enabled`; for launchd whether it was loaded.
  Distinguish "loaded" from "has a PID" for launchd (`service-job.ts` `readManager`).
- **Daemon pre-state**: whether a healthy daemon was running and was stopped by this operation.
  Record it; never claim its standalone launch can be recreated from HTTP health.

Ordering: keep today's successful order (role before the native install), because the service
starts the daemon once and reads the role at startup; writing the role afterwards would run the
wrong mode until a second restart. Add compensation for everything written before a native
failure.

1. Read both pre-images and validate ownership before any change.
2. If a healthy instance answers and is ours, stop it and wait for the writer lease.
3. Write the role (`mode: root`) if requested, atomically, remembering the exact pre-image and
   the bytes this operation wrote.
4. Install the native job (`locked.install`). Success is unchanged: the service starts the daemon,
   which reads the role written in step 3.
5. If any step throws, compensate with readback:
   - read the native manager again; only act when the candidate is provably absent or is exactly
     the definition this operation wrote;
   - restore the pre-image definition bytes (or remove the file this operation created), reload,
     and restore `enabled`/`active` for a previously owned job; leave a previously unloaded
     definition unloaded; never start a previously idle launchd job;
   - if a role was written, restore the config pre-image only when the current bytes still equal
     what we wrote;
   - if a healthy instance was stopped, try to start the restored job only when it was running
     before; otherwise report it as unresolved;
   - if any readback is ambiguous (`unknown`, changed definition, still loading), do not touch it;
     return `service_install_failed` naming the unproved steps and the private backup copy of the
     pre-image.
6. Preserve the primary error and attach component outcomes to the error message and JSON.

Linux partial `enable`: record `enabled` and `active` separately before the operation; after a
failure, disable only a unit this operation enabled and that still matches our bytes, then
restore the prior unit. Do not treat `rc=0` as proof; verify with a readback.

## CLI surface

- `cafe daemon install` failure exits non-zero with `service_install_failed` and a `next:` that
  says which component was recovered and which needs a person.
- `--json` gains `installed: false`, `recovered: { config, job, daemon }` and the primary error.
- `--dry-run` keeps the preview semantics already shipped (no lock, no writes, refusal on foreign
  or unknown jobs, no commands for an owned job).

## Acceptance

Use an injected runner and real files for deterministic tests:

1. launchd bootstrap failure on a fresh Home: config file absent before and absent after; the
   plist this operation wrote is removed; no job loaded; error is `service_install_failed`.
2. launchd failure on an owned job: exact old plist bytes restored, old job bootstrapped again and
   running if it was running before; `mode` unchanged.
3. `--root` failure: `config.yml` bytes and mode identical to the pre-image (or absent if it did
   not exist); a concurrent edit after our write is not overwritten.
4. systemd partial enable: unit enabled then reload fails → unit disabled only if we enabled it;
   previous `enabled`/`active` restored; readback verified.
5. Successful install still writes Root mode, still retargets, and the existing preview tests and
   `service.test.ts` stay green.
6. Unreadable manager: fail closed, touch nothing, report recovery-required.

Native acceptance on a real launchd (one unique job label, isolated Home) is a separate step that
needs the operator's agreement; the deterministic suite above is the merge gate.

## Non-goals

- No change to `update apply`/`rollback` (their own preflight is the other spec).
- No automatic retry against an unknown job.
- No standalone-process recreation.
