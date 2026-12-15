# Connector lifecycle and recovery

## Intent and alternatives

An explicitly enabled Connector should recover after a daemon or Host restart. A user can disable it without losing config/history, or restart just that Connector. The local CLI and Web should agree on what is going to happen and why it cannot happen. A gateway connection does not prove that the Cafe caller can submit Orders.

1. Keep detached CLI commands and add Web hints: exposes commands but cannot reconcile after reboot, and current start has no durable policy or process-owner witness.
2. Add native service jobs per Connector: creates another operator/upgrade authority and moves mixed-installation races to two service managers.
3. **One reconciler on the owning daemon, with the existing worker process semantics behind it.** No separate scheduler, distributed control or Web supervisor. CLI and Web are adapters for the same local operator command. Connector implementation and platform gateway stay outside the daemon process.

## State and commands

- Keep installed artifact, protected identity/config, durable run intent, process witness and external readiness distinct. Only an explicit authorized enable records enabled. Upgrade/reboot cannot infer enable from an old running marker. A verified detach from an older CLI needs a handoff or a clear refusal, never a parallel start. Disabling does not uninstall or revoke identity. Restart is local and does not secretly enable a disabled Connector.
- Serialize install/enable/disable/restart/uninstall using one owning-Home contract. Verify process incarnation plus Home/Connector ownership before adopt, signal or claim running. Duplicate commands, lost replies and numeric PID reuse must not double launch or signal an unrelated group. The reconciler owns retries; don't stack disjoint persistent retry loops. Transient failure has bounded backoff; terminal config/caller failure explains the next action. Observe recovery only after the relevant identity/writer gates; queued retries cannot override a disable or newer operation. Host shutdown and intentional disable are not the same command.
- Bind controls to locally authenticated operator authority, not a shared read token, a remote label, or a Connector credential. A closed listener, HTTP status, PID or raw log line is not an identity witness. Keep secrets, absolute paths and raw logs out of Web responses. Report intent, runtime/readiness and a bounded structured reason. Older daemon has read-only fallback; do not expose mismatched lifecycle controls.

## First independently useful cut

Prove identity repair and start readiness ahead of changing process ownership. Legacy trusted installation with neither protected marker may be enrolled only via an explicit authenticated local action; don't overwrite an artifact or its settings. Incomplete, conflicting, or previously revoked identity is not a fresh legacy install. Keep one principal per proven installation across retries. Establish how to distinguish crashed partial enrollment, pre-credential installation, and deleted/revoked protected state before implementing the migration. Route Store mutations through the owning writer rather than adding a new CLI writer. An older installer that bypasses the new contract must not race a product reconciliation; define a migration interlock or postpone automatic start. Do not reuse the observed old caller name as ownership for historical Orders.

## Independent review disposition

The current installation marker is written before provisioning and cannot distinguish pre-credential installation from interrupted enrollment or deletion. A missing binding alone cannot distinguish an interrupted registration from revocation. Require independent provenance for the legacy case, and a durable pending enrollment record bound to the verified installation generation for repair/retry. A valid protected pair plus matching binding remains the same principal. Record revocation and remove the lookup binding together before cleanup, including when the files are missing; a repair must never recreate a revoked binding. Only the leased daemon writer may own these effects once the migration is active.

There is no mixed-version interlock yet: older binaries can bypass the maintenance lock, and current detached start/stop do not take that lock. An authenticated endpoint with the current lock is therefore not sufficient. Start with an isolated proof of a single explicit CLI operator repair, a crash between file publication and durable binding, lost reply and concurrent replay, wrong Home and revoke, with no worker spawn or artifact/config rewrite. Gateway connectivity and Cafe caller eligibility are separate observations. Restrict Web to safe diagnostics until Home-scoped operator authorization and the single process owner have been proven. No live repair or automatic recovery in this round.

## Acceptance and limits

Isolated tests first: concurrent enable, retry after lost response, valid previous identity and incomplete/revoked identity, no artifact overwrite, restart only same-home instance, disable during retry, reboot/restore enabled versus previously stopped, stale PID versus unrelated process, and missing platform configuration. Check distinct gateway-connected and eligible-to-submit observations with a fake platform; only an explicitly authorized platform test verifies actual Discord round-trip. Prove normal Orders pay no new work and no additional steady-state process supervisor. No third-party call, install, identity migration or restart on a live Home is implied by this design.
