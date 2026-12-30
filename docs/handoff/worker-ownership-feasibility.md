# Worker ownership feasibility

This is a read-only feasibility record, not a worker containment feature or a guarantee of cleanup.

## macOS observation

On macOS 26.6.2 arm64 (Darwin 25.6.0), the isolated experiment used only disposable local child processes. After a grandchild called `setsid()`, the original process group could be killed and disappear while the grandchild remained alive, reparented to PID 1. In the control without `setsid()`, killing just the leader left the original process group visible. The investigator confirmed each experimental process exited. A kqueue probe using `EVFILT_PROC` with `NOTE_TRACK` was refused with `ENOTSUP`; ordinary fork/exit notifications for the watched parent did not follow the grandchild. `launchd.plist(5)` describes cleanup of the job's process group, not arbitrary children outside it.

The existing managed Pi shell records its process group at launch and checks for group absence, including after the leader exits. That is useful evidence within the group, not proof about an escaped descendant. The supervisor currently can relaunch after the guard exits. Its guard identity protects registration and its persisted runtime metadata is not a committed proof of all work owned by an execution generation. Pi's user/RPC shell can also bypass the built-in model shell's `tool_call` hook. Do not expand a `ps` scan, argv/cwd matching, a PID age cutoff, or a process environment marker into cleanup authority.

## Linux proposal, unverified

A delegated cgroup v2 subtree can define an execution generation independently of POSIX process groups. Candidate design: commit the slot/generation and its OS identity before starting user code, establish membership before ordinary execution, and check emptiness from `cgroup.events` after cooperative exit or an authorized generation-specific `cgroup.kill`. This would also cover children of subgroups and `setsid` within the same cgroup. Commands intentionally moved out by a permitted UID or delegated to unrelated daemons would require a different trust contract. The current Cafe systemd unit has not established this delegated capability. Foreground runs, CLI auto-start and the systemd user service must be considered independently. No Linux implementation or result is claimed: execution in the existing test VM was not authorized by the session permissions.

## Next decision

Use a persistent fence per managed slot to distinguish `previous execution not confirmed stopped` from an ordinary restart. Unreadable ownership, missing migration evidence, and stale callbacks cannot release a slot or authorize sending signals. Other slots can continue. Test Linux with disposable siblings, an escaped-PGID descendant and controller restart inside an explicitly authorized test environment; verify that only the owned cgroup empties. On macOS, keep cooperative and observed same-group paths and surface unknown state. Any future automatic enforcement requires its own design and proof across supported runtime entry points.
