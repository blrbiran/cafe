# A directory is in use when the roster says so or a terminal is open in it

Round 197 · issue #558 · owner decision Q178

## Problem

Cafe keeps two writers out of one directory. For a member with `mode: tui` it stores a reservation. When that member leaves the roster, changes directory or becomes a background member, the reservation stays until a person confirms with `cafe team release-tui <id> --closed` that the terminal is closed, also when no terminal was ever opened. Changing a member from `tui` to `headless` in the same directory conflicts with the member's own old reservation, and there is no way out (#558).

Cafe can see for itself whether the terminal is open: a session registers with its process ID.

## Rule

A directory is in use when one of these holds:

1. a committed roster gives it to a terminal member or to a member that can write (unchanged);
2. a background writer that is being stopped still runs (unchanged);
3. a terminal session that worked there under an earlier roster still runs.

Nobody confirms anything. A pi that never joined Cafe is not a member; Cafe knows as little about it as about an editor that is open there.

## Changes

- `RosterWriteScope` gets `terminal?: { pid, startedAt }`: the last terminal session that registered as this member from this machine. The daemon records it at registration. `startedAt` is the process start time, so a reused process ID is not mistaken for it.
- When a commit, a revoked directory or a relocation drops an entry, the entry stays (marked `stale`) only while that process runs. It is checked when it is read; a finished one is removed.
- A stale entry blocks a new writer or terminal in an overlapping directory. Exceptions, as today: a terminal member whose entry did not change, and the same terminal member coming back to the same directory, which takes its entry over.
- The error is `terminal_open`: `<member>'s terminal (process <pid>) is still open in <path>`, next: close it, then `cafe team sync`. A start that fails for this reason at daemon start shows the same code in `team status`.
- Without a process ID (an older or foreign client), the connection decides. The daemon closes the connection of a session whose roster entry changed, so the directory is free then.
- Removed: `reservationId`, `cafe team release-tui`, `cafe team paths --stale`, `/api/team-tui-reservations`, `staleTuiReservationIds` in the relocation record, the code `terminal_reservation`, and the reasons `retired`, `directory_missing` and `directory_identity_changed`. A directory that was moved or replaced is captured again by the next sync.
- Stored entries of the old form need no migration: a stale one has no process and is dropped.

## Risk

This check protects against two agents writing in one directory. A terminal that is open but was refused at registration, because the roster had changed already, is not recorded by that attempt; it is recorded from its last successful registration. A terminal opened for the first time after its entry was dropped never was a member.

## Tests

- `tui` to `headless` in the same directory: works with no terminal, also in a dry run, and starts the worker. With a live process it is refused with `terminal_open`, and works once the process ended.
- The same across a daemon restart; a process ID with another start time does not block.
- Removing a nested terminal member, moving a member, revoking a path, relocating a team.
- Different members in overlapping directories are still refused.
