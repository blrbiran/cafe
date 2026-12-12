# Online database backup (#364)

`cafe daemon backup --to <file>` takes a consistent SQLite snapshot of the local `CAFE_HOME`. It works with a running or stopped daemon and uses the same file regardless of HTTP target settings. The command reports the output file and the snapshot schema version. The destination parent must exist. The file contains Cafe's database, including private history, so it is created with mode 0600. Attachments, configuration, and TLS files have their own lifecycles and need separate backup for a full Home restore.

## Approach

An SQLite online backup copies committed pages and preserves row IDs, including implicit row IDs. A read transaction on the independent source connection fixes the snapshot at its first read. This prevents concurrent writes on the WAL database from restarting the copy repeatedly. The Node API is available at Cafe's Node 22.19 floor. `VACUUM INTO` compacts and can change implicit row IDs. Copying the database file skips committed pages in WAL. Streaming through the daemon would add a credential and transport surface for a local filesystem operation.

## File contract

- Open the existing nonempty regular source file read-only. On the independent connection, set a bounded busy timeout, `BEGIN`, and read `user_version` to fix the snapshot. Hold the transaction through `backup()` and close the source before checking the output. Ordinary WAL writers may continue. While the snapshot is active, WAL checkpointing cannot reclaim the pages it still references.
- Resolve the destination parent to its canonical path. Accept output outside the canonical Home, or under its `backups` directory. Leave active state paths and source sidecars reserved. Refuse an existing target, including a dangling symlink. Use a parent controlled by the operator. A missing parent gets a create-directory hint.
- Create a private temporary directory beside the destination and use SQLite backup for the staged file. SQLite may copy WAL mode from the source. Open the staged file independently, switch it to `journal_mode=DELETE`, run `quick_check`, and verify `user_version` before closing it. Sync the mode-0600 file, publish with a same-filesystem hard link, then sync the parent directory. The link fails atomically if another writer created the destination. A failed parent sync reports that the file was published and its directory durability is uncertain. Release resources on success and on caught failures. A killed process may leave a private staging directory. The command targets macOS and Linux filesystems that support these operations.
- `packages/cli/src/database-backup.ts` owns the reusable local snapshot lifecycle. The existing upgrade backup keeps its stopped, raw database-and-sidecars contract. The online result opens on its own, including from a read-only directory. A full backup of the Home, scheduled backups, and automatic detection of earlier hand copies are separate work.

## Verification

Run the CLI against an isolated WAL database with a committed row absent from the main file. Open the exported file without sidecars, read the exact schema version and data, and confirm permissions. Check absent source, existing destination, and reserved Home paths. Exercise the shared primitive during an actual concurrent write with the same SQLite API. Record the measured fixture and timing separately from production performance claims.
