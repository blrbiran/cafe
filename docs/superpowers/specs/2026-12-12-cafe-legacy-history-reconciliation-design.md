# Legacy Order history reconciliation

Issue #376, draft for independent review. Current protocol 7, schema 12. A Root still holds legacy Order history. Some upgraded children have a synthetic creation ID, incomplete owner identity and missing rows below an already-advanced receive position. A healthy position alone cannot establish completeness.

## First deliverable

Use two disposable Home fixtures containing synthetic snapshots of the old shapes. One fixture starts with an already advanced cursor. Build the dry, read-only evidence stage and assert that it distinguishes:

- Known local identity and authenticated historical Root bindings that uniquely corroborate the emitter. A present-day slug, or a matching sequence number without the same origin, does not prove the emitter. Keep unknown or ambiguous rows explicit.
- A synthetic creation and a canonical creation with matching Thread, exact Order, known origin, type and equivalent immutable payload. Legacy missing fields and serializer differences need versioned evidence and deterministic equality rules. A mismatched payload, owner, replaced Order or manual tombstone is a different case, even when sequence numbers coincide.
- A row already present under another canonical identity, a row eligible for local normalization, and an absent row that needs verified history from the authoritative peer. Count unresolved rows and report stable identifiers without bodies or credentials.

## Mutation and replication boundaries

- No compatibility relaxation on the live ingest or owner authorization path. Old data normalization is an explicit maintenance operation on eligible stored legacy rows. First prove an independently readable SQLite backup, hold the existing writer lease through writes and verification, and use a transaction for row changes and any affected index/projection state. Preserve the original copy on failure.
- Inventory `events` identity columns and JSON, origin position uniqueness, assignment references, search metadata, pending/replay entries, thread host membership, tombstones, and JSONL mirror export offsets before finalizing any rewrites. Local row sequence and log positions must stay stable. Never assume the order and origin keys of one dogfood sample apply to all legacy data.
- Repair below the cursor through a bounded resumable fetch of verified source history by exact Thread/Order. Keep the existing participation and identity checks. Existing `log/prior` only serves authorized history within bounds; validate whether it supports this case before choosing the transport. Keep normal replication moving. Do not rewind a live cursor or reinterpret deterministic rejections as retryable failures.
- Acceptance requires both zero duplicate logical creations and the absent owner rows coming back in the fixture. Repeat the repair after interruption and verify equal, ordered evidence and unchanged unrelated histories. Raw counts, source prefix positions and skipped counters are cross-checks. Use an explicit unresolved inventory if an authoritative source no longer has the row.

## Review disposition

The current store selects the newest committed creation as the ownership source. Adding a second creation changes that choice, and rewriting an event ID changes journal, search, assignment and pending relay references. An appended repair also has a new local sequence and shipping position. Decide logical creation identity and the meaning of repaired history order before any apply contract.

Current host bindings cannot prove past ownership on their own. The importer may assign sequence positions locally. A comparison tool may describe matching payload and an ID or position difference, but must never call a row authenticated or eligible to apply based on that evidence. `log/prior` currently serves Thread-level orphan history, has mode and membership restrictions, and does not define the exact-Order maintenance contract. Keep that transport decision out of the first deliverable. A manual or retention tombstone and missing receiver Thread are explicit blockers for repair in the initial scope.

The reviewed first deliverable is an offline exact-Order comparison between two closed SQLite snapshots for specified Thread and Order IDs. Report synthetic versus matching or conflicting creation evidence, candidate missing IDs, and any matching receive cursor in the source's current log identity. Positions describe evidence only. Emit a versioned body-free report. Production apply, publish policy, and real Host evidence remain separate gates.
