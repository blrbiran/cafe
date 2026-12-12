# Lazy schema fence and collection release

See the [reviewed design](../specs/2026-12-12-cafe-lazy-schema-fence-design.md) and [collection plan](2026-12-12-cafe-local-collection.md).

1. Separate read ceiling 13 from daemon open target 12 and shared Store target 4. The CLI probe reports the ceiling. Health reports the version actually on disk and the normal startup target.
2. In `insertEventRow`, use the same policy interpretation as `eventRoute` to fence valid carriers at 13, inside the existing transaction. Keep no memory-only witness. Test each carrier, a malformed marker, rollback followed by retry and JSONL import.
3. Share the downgrade version check between the automatic and explicit paths. Reject known incompatibility before taking a healthy daemon down. Recheck under the writer lease at the switch. Keep the failed candidate current on refusal and report the original health problem and available recovery path. Verify a live candidate that only fails the snapshot check, a candidate that moves the schema past the previous release, and explicit refusal.
4. Before changing the production advertisement, use independently built and installed predecessor and candidate packages. Check launchd/systemd-managed and manual starts, the managed automatic and explicit rollback paths before and after the fence, and actual restore of a verified pre-update owner backup. Verify admitted policy history through the first supported topology. The candidate's acceptance and old launch refusal alone do not satisfy the matrix. The runtime smoke suite is separate from this matrix.

Do not add a protocol bump or a table for this fence. Keep the release hold until step 4 passes. Never use a stale peer's copy as an owner backup.
