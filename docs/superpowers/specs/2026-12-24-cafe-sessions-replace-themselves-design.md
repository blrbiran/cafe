# Sessions load a new cafe by themselves

Status: implemented in Round 187 after an independent review. Replaces the rule "restart open sessions after an update".

## Problem

After an update that changes the protocol, every open Claude Code, pi and omp session is refused with `protocol_mismatch`. The client cannot tell this from a dropped link: it reconnects with the same old code every few seconds until a person restarts the session. On the owner's Mac a Claude Code `session-host` started before 0.3.0 was still doing so hours later. `cafe serve` and a foreground `cafe barista run` behave the same.

## Rule

**A local daemon that refuses a session because it speaks a newer protocol proves that newer code is on this machine: the session loads it instead of redialling.**

The daemon runs that code, its start points the Home's links (`extension/cafe.js`) at it, and the launcher in `bin/cafe.js` picks it. So no file or version has to be compared. Any other mismatch (a remote daemon, a daemon older than the session, a rollback) keeps the ordinary redial: reloading would give the same code.

- The refusal to a local agent carries the daemon's protocol number (`issues: { protocolVersion }`).
- `CafeClient` takes `outdated?: { canReplace(): boolean; replace(): void }`. On that refusal, first connect or later, it stops redialling and calls `replace()` when `canReplace()` allows; else it behaves as before.
- The hello says `replacesItself: true` when `canReplace()`. The daemon then does not record a stale session, so `cafe doctor` and `cafe daemon status` name only sessions that need a person.

**Four attempts, then a person.** `CAFE_RELOADS` in the environment counts them and survives both `execve` and an in-process reload; a successful connection removes it. They wait 0 s, 10 s, 1 min and 5 min, because during an update the launcher picks the new release only after its health check. After the fourth the session redials as before and counts as stale. New code whose first dial fails (no daemon yet, or the old one is back after a rollback) keeps dialling too; it does not exit.

## Processes: `session-host`, `serve`, foreground `barista run`

One helper, `SelfReplacement` (`packages/cli/src/self-replace.ts`):

1. No new Order is started from the moment of the refusal. The current one finishes.
2. It waits until the holder is idle, and for a session-host also not paused (a new process would start unpaused).
3. It checks that Node and the launcher still exist. The path in `argv[1]` can name a release that was removed since; then `<home>/current/bin/cafe.js` is used. A failed `execve` aborts the process and cannot be caught, so this comes first.
4. It stops the holder and calls `process.execve` with the same arguments. PID, pipes and terminal stay, so the Claude plugin sees one process that reports `ready` a second time.

The new process does not require a running daemon at its start (`ensureDaemon` is skipped): the client redials. The same holds for a reloaded pi extension. Workers the daemon supervises (`CAFE_HEADLESS=1`) never replace themselves; the daemon stops and starts them around an update.

The plugin takes a second `ready` as unpaused, and a `none` (the new release refuses the `.cafe`) as no longer connected.

## pi

pi can reload its extensions in place and keeps the conversation. When the session is idle, has no Order, no dialog and no text in the editor, the extension dispatches its own internal command with `sendUserMessage("/cafe-reload", { expandPromptTemplates: true })`; the handler calls `ctx.reload()`. An `input` handler swallows that text, so a pi that does not know the option never sends it to the model.

A reload is a new registration, and only the asker may read an Order's results. So the old code leaves a handover on `globalThis` (Round 188): its Agent ID and proof, the Orders it still waits for, its delegations, Orders it received but did not start, an observer's unreviewed failures, and results that have not woken the model yet. The slot is cleared when the reload returns or pi refuses it, and only a `session_start` with reason `reload` reads it. The new code registers as the same Agent and the ordinary catch-up after a reconnect brings the rest. The handover is plain data with a version; it always goes from older to newer code, so a later format must still read this one. If the daemon no longer knows the Agent, the session registers as a new one and says which Threads it cannot follow.

## omp

omp has no reload that loads extension code, and it would send the command to the model. The status line asks the person to restart the session.

## What does not change

- An Order that is running when the refusal comes: `cafe update` drains first, so normally there is none. Its answer cannot be delivered over the old protocol.
- Sessions opened before this release do not have the code and need one last restart.

## Not doing

- Speaking two protocol versions: a permanent layer for a state that lasts seconds.
- Respawning from the Claude plugin instead of `execve`: `serve` needs `execve` anyway.
- Loading new code when only the release changed and the protocol did not: such a session works.

## Tests

- Client: newer local daemon → replaces once and does not redial; older daemon, no number, exhausted attempts → redials; first connect and later.
- Daemon: refusal data; a self-replacing hello is not a stale session.
- `SelfReplacement`: idle, delays, launcher fallback, never under a supervisor.
- End to end: a `session-host` speaking an older protocol is refused, keeps its PID and pipe, and answers an Order as the new code.
- Extension: dispatches only when idle; the text never reaches the model; after a reload the same Agent gets a held wake and a later answer, each once; omp asks the person.
- Real pi in RPC mode (no model call): an extension with an older protocol reloads the current one through a link and registers.
