# Native managed collection rollback drill

This drill supplies the installed-binary launchd evidence required by the [local collection schema fence](2026-12-12-cafe-lazy-schema-fence-design.md#verification). A failed candidate must restore service when the old release can still open its Home. Once the candidate commits collection policy, it must preserve the Home and explain the refused downgrade.

## Approach

Use the real updater and native launchd with a randomly named fixture job, a generated plist under a private scratch account directory, and independent scratch Homes. Build trusted, separately versioned predecessor and candidate packages from private source copies. The only fixture changes are a literal `127.0.0.1` bind in both daemon entry points, the unique candidate version, and collection advertisement in the candidate. Verify both binaries and the actual loopback listener and record the revisions and archive checksums. Use plaintext in these isolated Homes with discovery disabled and no saved workers, external router, connectors or peers. The production build retains its existing default. Existing source drills cover mixed-version replication and original-owner recovery.

Call the unchanged `applyUpdate` and `rollbackUpdate` APIs with the native runner and existing service-job options. Before bootstrap prove the real GUI domain is readable and the random label is absent. Use `serviceFile` to derive the native plist path. Stage the predecessor and seed matching `current` and `update.json`. A private loopback forwarding endpoint passes health, drain, shutdown, and predecessor snapshots, and fails every candidate snapshot. In the schema-13 case, the first rejected snapshot waits on a bounded check for an accepted two-recipient Order with persisted policy and both replies. Direct health and snapshot must prove the candidate works, with matching manager PID, Home and version. Accept only the injected snapshot error as the primary update failure.

## Checks

- Predecessor starts under launchd with schema 12, health and snapshot available, manager PID matching the daemon PID. Preserve one exact original Order across both cases.
- No collection write. After the injected health failure, automatic fallback restores the predecessor and exact original result. Verify `current`, `update.json`, native job, active PID, schema and pre-update backup. The candidate is no longer active.
- Committed collection write. Confirm both answers by original IDs and schema 13 on disk. The fallback refusal keeps the candidate selected and running, preserves both Orders, clears `pending`, keeps `lastGood`, and identifies an openable schema-12 backup. Explicit rollback also refuses. Make a consistent schema-13 database backup using Cafe's SQLite backup path. Boot the predecessor in foreground and with a separate native job against fresh copies, verify the specific schema refusal, and compare persisted event rows and schema before and after. Use the original synthetic Host name and operator key to boot the predecessor from a copy of the updater's backup. Read the original exact result and report with the original requester credential. The old binary never tries to open the active Home.
- Read fixture state before unloading only the jobs this drill started. Verify their disappearance and retain private scratch evidence. Do not touch the default Cafe job, user config, incoming traffic, or external service endpoints.

## Reproduce

Build the schema-12 checkout (for example, `b7869aa`) and the reviewed candidate separately. In each private copy of `packages/cli/src/groups/daemon.ts`, pass `bind: "127.0.0.1"` in the `daemon run` call to `runDaemon`. In the candidate copy only, give `package.json` a distinct prerelease version and include `local-collection-v1` in `CURRENT_FEATURES`. Run `npm ci`, `npm run release:build`, and `npm pack ./release` in each copy. Record each source revision and archive's `shasum -a 256`, then run from this checkout:

```sh
node scripts/check-managed-collection.ts <old.tgz> <old-sha256> <candidate.tgz> <candidate-sha256>
```

The drill waits out the old job's initial `ThrottleInterval` so a launchd scheduling delay cannot masquerade as the intended snapshot failure. It exercises the early incompatibility refusal and compatible fallback through native launchd. Schema racing the in-lease recheck, manager-side partial activation, and native systemd need separate evidence. The package fixture changes and synthetic snapshot fault are part of the evidence. Production advertisement stays held.
