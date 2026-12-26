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

- `RosterWriteScope` gets `terminals?: { pid, startedAt? }[]`: the terminal sessions that registered as this member from this machine. A session may leave Cafe and stay open while the next one starts, so it is a list; finished ones are dropped when it is read. The daemon adds an entry at registration.
- Running means `process.kill(pid, 0)` does not say `ESRCH`. The start time only proves that a process ID was reused: when it is known, was read again, and differs, the terminal has ended. A start time that cannot be read counts as running. It is read synchronously, some milliseconds with `ps`, and only for a terminal whose directory the roster no longer gives it: a commit must not be interleaved, and an ordinary sync reads none.
- When a commit or a relocation drops an entry, the entry stays (marked `stale`) only while one of its terminals runs. `cafe team remove` drops the team's entries by the same rule; until now nothing released them.
- A stale entry blocks a new writer or terminal in an overlapping directory. Exception: the same member of the same team with the same directory and the same declared mode takes its entry over, whatever the mode is. A terminal can hold a member declared headless, and then the worker does not start anyway.
- A terminal in the place of a read-only headless member has no entry, as today: the roster does not give that member the directory for writing.
- The error is `terminal_open`: `<member>'s terminal (process <pid>) is still open in <path>`, next: close it, then `cafe team sync`. A start that fails for this reason at daemon start shows the same code in `team status`.
- A terminal that registers as a roster member must send its process ID. Both clients that can do it do so already.
- Removed: `reservationId`, `cafe team release-tui`, `cafe team paths --stale`, `/api/team-tui-reservations`, `staleTuiReservationIds` in the relocation record, the code `terminal_reservation`, and the reasons `retired`, `directory_missing` and `directory_identity_changed`. A directory that was moved or replaced is captured again by the next sync.
- Stored entries of the old form need no migration: a stale one has no process and is dropped.

## Risk

This check protects against two agents writing in one directory. A terminal that is open but was refused at registration, because the roster had changed already, is not recorded by that attempt; it is recorded from its last successful registration. A terminal registered before this upgrade is recorded when it registers again, which the daemon restart of the upgrade causes. A terminal opened for the first time after its entry was dropped never was a member.

## Tests

- `tui` to `headless` in the same directory: works with no terminal, also in a dry run, and starts the worker. With a live process it is refused with `terminal_open`, and works once the process ended.
- The same across a daemon restart; a process ID with another start time does not block.
- Removing a nested terminal member, moving a member, relocating a team, removing a team and using its directory for another one.
- Two terminals of one member in turn, the first still open. A terminal that holds a headless member: other syncs work, removing the member keeps the directory taken until it is closed.
- Different members in overlapping directories are still refused.
