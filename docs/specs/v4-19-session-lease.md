# v4-19 — One Thread, one live external session (#272)

Status: **withdrawn before implementation** (2026-12-01, round 45). The owner approved the design,
but the independent review showed its premise does not hold in the code (see "Review"); back to the
owner for a decision. Nothing below is implemented.

## Problem, restated

A bridged Barista (`--agent codex|claude`) started with `--concurrency N` runs N worker processes
in one directory. The Daemon remembers which external session continues a cafe Thread under the key
`(kind, cwd, threadId)` (team members: `(kind, team:<team>/<member>, threadId)`).

The tester's proposal — one session per slot — would break the reason the key is shared: a
follow-up in the same Thread may land on any slot, and it must continue the same conversation.
Per-slot keys would silently start a fresh conversation whenever the slot changes.

The real defect is narrower: **two slots can use one external session at the same time**, and the
later `agent/session/set` silently overwrites the earlier one. A Thread has one open Order at a time
(`thread_busy`), so this needs a gap, and there are two:

- an Order closed by deadline, cancel or `--replace` while slot A's engine is still running; the
  follow-up goes to slot B, which resumes the same session id concurrently;
- whichever slot finishes last writes its session id, so a stale run can replace the newer chain.

## Design

1. **Key unchanged.** Sessions stay Thread-scoped per Barista directory (or team member). Any slot
   continues any Thread; a single worker behaves exactly as today.
2. **Exclusive lease per Thread session.** `agent/session/get` takes `lease: true`. The Daemon keeps
   an in-memory lease per key `{ agentId }`:
   - free, or held by this agent → grant, return `{ sessionId, leased: true }`;
   - held by another agent whose socket is still open on this Daemon → return
     `{ busy: true, holder: <address> }` without a session id;
   - a lease whose holder disconnected is released (on `onPeerClosed`).
   The lease is released by `agent/session/release` (new), and implicitly by the holder's next
   `get` for another Thread is NOT a release (a slot runs one Order at a time, so it releases
   explicitly in `finally`).
3. **The bridge waits for the lease.** On `busy`, the bridge logs "waiting for <holder> to finish
   this Thread's previous turn", keeps its Order heartbeat (already running) and retries every
   500 ms until granted, the Order is cancelled (abort signal) or the Order's deadline passes (then
   it declines `unavailable`, as any other failure to start). It releases the lease in `finally`.
4. **Compare-and-set on write.** `agent/session/set` takes `expected` (the session id this run
   resumed from, or `null` for a fresh start). If the stored id differs, the write is refused with
   `stale_session` and the bridge logs it; the newer chain wins. Without `expected` (older client)
   the write behaves as today.
5. **Compatibility.** An older Daemon ignores `lease`/`expected` and has no `release` method; the
   new bridge treats a missing `leased`/`busy` field as "granted without a lease" and swallows the
   `release` error. An older bridge never asks for a lease; it is not excluded by one either (it
   gets the session as today), so mixed slots of different versions behave as before.
6. **Optional, not now:** dispatch affinity (prefer the slot that ran the previous turn when it is
   idle) — a cache-warmth improvement, not needed for correctness.

## Acceptance (replaces the tester's criterion 1)

1. Two slots of one Barista never hold one Thread's session at the same time: while slot A's run
   for Thread T is in progress, slot B's run for T waits and starts only after A releases.
2. A run that resumed from session S cannot overwrite a newer session S' stored meanwhile
   (`stale_session`); the stored id is the newer chain's.
3. A follow-up that lands on another slot resumes the previous turn's session (continuity kept).
4. A lease holder that disconnects releases the lease; the waiting slot proceeds.
5. Team member keys (`team/member`) and the single-worker resume path are unchanged
   (`tests/team-sessions.test.ts`, `tests/followup-recovery.test.ts`).

## Review (independent subagent, 2026-12-01)

1. **There are no N slots per directory.** The supervisor launches exactly one worker whatever the
   concurrency (`supervisor.ts:716-721`: "Cafe sessions are serial, so only one worker is
   running"), and one bridge process runs its Orders serially (`barista.ts` `pump`). A deadline close
   does not stop the engine; the next Order for that Thread queues behind it in the same process.
   Cancel and `--replace` abort the run and wait for the engine to exit.
2. **Sessions are written before the turn, not after.** Both engines call `onSession` before the
   turn (`claude.ts`, `codex.ts`); on resume `sid === resume` and nothing is written. A write
   happens only on a fresh start or the resume-failed fallback. "Whichever finishes last overwrites"
   does not describe the code.
3. A follow-up goes to the previous responder (never the router), so a Thread moves to another
   process only when that responder is offline.
4. Authoritative team members are already one live process per member (`refuseDuplicateMember`).

Remaining real case: two hand-started `cafe barista run` processes with the same identity in one
directory, where a Thread moves to the second one only after the first went offline — then the
second resumes the first's session, which is the intended continuity. Recommendation: close #272
as "not reproducible under the supervisor"; no lease, no CAS.
