# Install failure recovery (#386)

Revised after independent review. This slice implements compensation for a fresh launchd installation when bootstrap fails and the manager still reports no loaded job. The [parent specification](../../specs/cafe-service-install-recovery.md) retains the terms for owned-job and systemd recovery.

## Design

Read the job under its existing lock and verify the daemon on the Home's configured loopback port. Shell daemon overrides and tokens are not used to install a local service. Request shutdown only for the verified Home, and acquire the daemon writer lease even when health did not answer. Use the lease for the role write. The role must reach the configuration before bootstrap, because `RunAtLoad` and `enable --now` can immediately start a new daemon that reads the role once. Release the writer lease before calling the manager so the candidate can start.

Read the config pre-image only after obtaining the lease. Keep its bytes and file mode, or record that the file was missing. Refuse symlinks and shared files. Stage each replacement in the same directory, preserving the exact staged identity and bytes for later comparison. Check the expected previous file just before rename. This catches observed changes and avoids treating another writer's file as this operation's output. Arbitrary editors do not share the job lock, so file comparison does not promise mutual exclusion with them.

On a fresh launchd failure, reacquire the writer lease. Require an affirmative absent result from the native manager and a missing or unchanged candidate definition. Remove only that unloaded candidate. Restore the exact config written by the operation, after comparing identity, bytes and mode. A loaded or unreadable job, held writer lease or intervening config edit receives `service_install_recovery_required`. A completed compensation returns `service_install_failed` with the original failure. If a standalone process was stopped, tell the person it remains stopped and give the local start command. An old installed service's recovery and partial systemd activation remain outside this slice.

## Acceptance

Use the injected launchd runner with real temporary definitions and config files. Cover a failed bootstrap with an unloaded candidate, retained config edits and a bootstrap that reports failure after loading the job. Native activation evidence requires a unique label and a disposable Home. The existing preview, success output and service ownership guard continue to apply. B2 is a separate deployment boundary.
