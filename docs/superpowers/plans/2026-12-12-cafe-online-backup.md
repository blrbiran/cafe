# Online database backup implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Export a standalone snapshot with `cafe daemon backup --to <file>` while the local daemon can keep writing.

**Architecture:** A local SQLite read transaction pins one snapshot. A verified rollback-journal copy is atomically published without replacing files.

**Tech Stack:** TypeScript, Node ≥22.19, `node:sqlite`, POSIX filesystems.

**Spec:** `docs/superpowers/specs/2026-12-12-cafe-online-backup-design.md`.

## Global constraints

- Local Home only, no stop, API call, migration, or changes to the existing update backup flow.
- Use a private staging directory and publish a mode-0600 file. Retain any pre-existing destination.

## Review focus

- Source was copied with a live WAL → verify committed WAL-only rows and a sidecar-free rollback-journal result.
- Source changes during the copy → use an independent writer and verify the exact pinned snapshot.
- Existing or concurrently created destination → publish exclusively, preserve its exact contents.
- Destination in the active Home, including aliases through symlinked parents → reject except the canonical `backups` directory.
- Missing or malformed source → publish nothing; keep the source untouched.

### Task 1: Verified local backup

**Files:** Create `packages/cli/src/database-backup.ts` and `tests/daemon-backup.test.ts`. Update `packages/cli/src/groups/daemon.ts`, `tests/fixtures/cli-command-tree.txt`, and `README.md`.

**Interface:** `backupDatabase(home: string, target: string): Promise<{ file: string; schemaVersion: number }>`.

- [x] Add CLI tests for WAL-only data, `schemaVersion`, `journal_mode=delete`, permission bits, absent source, reserved paths, and an existing dangling link or file. The tests first failed because the command did not exist.
- [x] Implement the primitive and CLI adapter. Read the source through a pinned transaction. Convert, check, and sync only the private staged SQLite output. Link the staged output to the requested path without replacement and sync its directory. Document the local file scope and excluded Home data.
- [x] Exercise a concurrent writer during a multi-page copy with Node 22 and 24; verify the source can commit and the backup stays at its pinned version. Tests use the real SQLite backup progress boundary, including a racing publisher. Regenerate and verify the CLI help snapshot.
