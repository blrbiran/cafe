# Effective startup role

Standalone runtime override separation is a prerequisite for the [managed role contract](2026-12-15-cafe-managed-service-role-design.md). `daemon run --root` overlays the loaded YAML-owned `mode` on the same object later passed to `saveConfig`. An unrelated rename, router update, or TLS enrollment save can then make a temporary override persistent, changing the next unoverridden startup.

## Decision

Pass the effective startup role separately, once, to startup role-dependent code. `Daemon` derives `isRoot` from this resolved role (and falls back to the supplied config when constructed without a startup override). Bootstrap, discovery, startup log, and Health observe the same interpretation; existing role-dependent daemon behavior continues to use `isRoot`. Ordinary saves serialize the loaded config with existing legitimate mutations, never an ephemeral role. A persistent role change explicitly requested through an existing entry point remains the authority for subsequent unoverridden starts. Preserve the behavior of startup overrides for other keys such as port and upstream address in this slice. Existing runtime config reads describe the role actually in force and continue to compare it with disk; the special presentation for a verified native unit is a later managed-role concern.

Targeted compensation at rename would miss the other save paths. Maintaining a second complete config copy would introduce more state. A resolved scalar role leaves the single runtime config available for legitimate changes. All saves made from that long-lived config preserve the latest saved `mode` in one shared helper, including initial TLS enrollment. This also covers a completed `config set mode` followed by an unrelated save in the running process. Explicit persistence still uses ordinary short-lived config writes. This changes neither concurrent config file write semantics nor any Order hot path.

No new flags, service definition format, writer lock, package activation, protocol, or schema change. Real TLS signing, manager definition ownership, known release pair compatibility, crash takeover, and automatic migration remain release gates for the managed design; this slice does not infer new capabilities from Health.

## Review disposition

The runtime save validates the disk role, not unrelated pending keys. A role-read or write failure leaves the current Root address and link in force. Background discovery logs the failure and may retry instead of treating an unpersisted change as live. This slice preserves existing TLS bootstrap behavior for a Home with an upstream configured. The regression proves a signing-capable CA and an unoverridden child start in a standalone scratch Home. A cross-Host CA transition and managed-role activation still need their own native evidence.

## Acceptance

Run an isolated daemon with a saved child fallback and a temporary Root request, check effective Root and unchanged persistent mode at startup, use a normal supported mutation to save a different property, and check the property persists while the disk role remains child. Start again without the override and read back child mode. Exercise the converse runtime override or existing TLS/bootstrap and hot-config controls to catch an accidental use of the persisted rather than effective role. Current explicit persistent configuration changes must retain their existing behavior.
