# Reboot-stable team directory identity (#335)

Status: approved with changes after independent review, 2026-12-18 (Round 149). Replaces the 2026-12-12 [stable directory identity draft](2026-12-12-cafe-stable-directory-identity-design.md); its six-outcome table, observation epochs and per-boot confirmations are not adopted.

## Problem

After a macOS restart, APFS reports a different `st_dev` for the same directory while the path and inode stay the same. Persisted records compare `dev`:

- the stored per-member launch hash in a team sync state mixes `dev`/`ino` into launch settings, so the next `team sync --dry-run` lists every headless member under `restarted`;
- committed write scopes and TUI reservations compare `${dev}:${ino}` ancestor strings, so `team start` meets its own reservation, or a committed writer reads as a changed directory;
- external path grants compare `dev`, so they turn stale for a directory that never moved.

## Decision

**Launch settings and directory identity are separate questions.**

- The launch hash covers only declared values: agent, executable, model, mode, member path, declared access and environment.
- The stored per-member launch hash is not needed. Workers never outlive their daemon (restore reaps survivors and relaunches from the synced spec), so the running worker's own spec is the daemon's record of what it launched. New sync states write `members: {}`; any stored hash is ignored. Older binaries read the empty map and fall back to the worker's spec, so a rollback causes no restart storm.
- The old line-1062 hash comparison was the only place that noticed a running worker's directory being replaced. It becomes an explicit check: each team worker keeps, in memory, the identity of the directory it was launched in; sync revocation, start-while-running and the unsafe-worker sweep compare that identity with the live one through the helper.

**Directory identity ignores `dev`.** One helper module owns capture, parsing and comparison:

- `ancestors` keep their `dev:ino` strings, so an older binary still reads the same-boot records it understands. A parallel optional `births` array carries each directory's birth time (empty string when unknown).
- Two identities match when the inode parts are equal and, if both births are known, the births are equal. `dev` is never compared.
- A birth time is known only when it is greater than zero and differs from the directory's ctime: Node falls back to ctime or zero where the platform has no birth time (Linux without statx btime), and a directory's ctime changes whenever an entry is added.
- Every comparison that used `ancestors[0] === …`, `ancestors.includes`, `indexOf`, `slice(1).includes` or `grant.dev === stat.dev` (including the grant de-duplication in `trustMemberPath` and the stale-grant reason text) goes through the helper. Path containment stays the fail-closed base for overlap.
- Path grants keep `dev`/`ino` for older binaries and add `birth`. Re-trusting an existing grant adds its birth on that write path; reads never write.

## Known limits

Where birth time is unknown, inode alone decides. Volume roots share small inode numbers (for example `/` and other volume roots are inode 2), so a legacy record may report a false overlap across volume roots until the next capture — fail-closed and transient. Swapping two same-named volumes at one mount path is not detected when birth time is unknown. No boot identifiers or confirmation state are added for these cases.

## Verification

- Helper unit tests: legacy vs new records, unknown birth (zero or equal to ctime), birth mismatch, ancestor search with mixed records.
- Restart simulation with real stores: a grant, a committed write scope, a TUI reservation and a stored launch hash written under a different `dev` are accepted, do not produce a `restarted` plan, and `team start` does not overlap its own reservation.
- Inverted tests: `tests/supervisor-team.test.ts` and `tests/team-path-auth.test.ts` cases that mutate `dev` now expect acceptance; inode or birth mutation is the negative control.
- A running worker whose directory is removed and recreated at the same path is still revoked by sync.
- One real APFS restart remains an external check (tester).
