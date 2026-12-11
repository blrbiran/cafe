# Legacy History Evidence Implementation Plan

> **For agentic workers:** Use superpowers:test-driven-development. This plan covers the offline evidence stage of #376.

**Goal:** Classify evidence about an exact legacy Order on two closed SQLite snapshots without modifying either file.

**Architecture:** Use the current database columns to retrieve only the selected Thread/Order, look up the source log ID and matching receive position, and print body-free JSON. Keep a small comparison function in a single runnable script. No public Cafe command, protocol, schema or runtime changes.

**Tech Stack:** TypeScript, `node:sqlite`, Vitest.

**Spec:** [Legacy history reconciliation](../specs/2026-12-12-cafe-legacy-history-reconciliation-design.md).

## Global Constraints

Use SQLite read-only and explicit closed snapshots. Preserve case-sensitive exact IDs. Treat comparisons as evidence without asserting authenticity. Return no Order text, credentials, payload hashes or whole histories. The test uses only synthetic temporary data.

## Review Focus

- A synthetic receiver creation and matching source payload can have different IDs. A different Thread with the same Order ID is irrelevant.
- A bad payload, multiple creations, missing source/receiver rows, or a manual/retention tombstone must not look like a proven match.
- Classify missing source event IDs separately from a matched synthetic creation. Receive position is matched by the caller's peer and the source log ID, not by an arbitrary cursor.
- Reject snapshots with WAL or journal sidecars and avoid reading or writing their data. Rerunning on unchanged snapshots returns the same report.

### Task 1: Compare one Order

**Files:** Create `scripts/legacy-history-evidence.ts` and `tests/legacy-history-evidence.test.ts`. Export `compareLegacyHistory(sourceFile, receiverFile, threadId, orderId, peer)` and accept those five arguments from the script entry. Use `events`, `deleted_threads`, `log_received` and `kv` when relevant, with parameterized queries. Name missing IDs and source positions using stable order, bounded by an explicit exact-Order row count limit. Report an unavailable cursor when it cannot be associated unambiguously. Compare creation payload via `canonicalJson` on the `event` body only, while reporting `host` mismatch and host-ID evidence separately as uncertainty rather than accepting it. Decline to classify duplicates of competing creations as a trusted match. Use the existing repo tests for Node script conventions.

- [x] Exercise missing IDs below a cursor, divergent creation, a differing Thread, tombstone, and byte-identical reruns on synthetic snapshots. Assert neither file changes.
- [x] Observe the wrong classification of arbitrary differing IDs before requiring the actual `<orderId>:created` shape.
- [x] Implement the script, validate arguments and document input/output limitations in `--help`.
- [x] Run `npx --no-install vitest run tests/legacy-history-evidence.test.ts --maxWorkers=1` and `npm run typecheck`. The apply stage remains out of scope.
