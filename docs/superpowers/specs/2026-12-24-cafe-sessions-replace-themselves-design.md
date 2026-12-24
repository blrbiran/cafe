# Sessions load a new cafe by themselves

Status: draft for review. Round 187, part A. Replaces the rule "restart open sessions after an update".

## Problem

After an update that changes the protocol, every open Claude Code, pi and omp session is refused with `protocol_mismatch`. The client cannot tell this from a dropped link: it reconnects with the same old code every few seconds until a person restarts the session. On the owner's Mac a Claude Code `session-host` started before 0.3.0 was still doing so hours later. `cafe serve` behaves the same.

## Design

One rule, in one place: **`protocol_mismatch` is about this process, not the link. `CafeClient` stops redialling and reports `outdated`; the holder loads the current code.**

- `CafeClient` gets `onOutdated(fn)`. On that refusal (first connect or a later one) it emits `outdated` and schedules no reconnect. Without a listener it keeps today's behaviour.
- `replaceWhenOutdated(client, { idle, stop })` in the CLI handles processes: when `idle()` resolves (the current answer is finished), it calls `stop()` and then `process.execve(node, [...execArgv, ...argv.slice(1)])`. The PID, pipes and terminal are kept, so the Claude plugin and the person's terminal see one continuous process. `bin/cafe.js` is the launcher, and it already picks this Home's current release (`launchTarget`). Used by `session-host` and `serve`.
- The pi extension reloads itself: when pi is idle, it dispatches its own command (`/cafe reload`) with `sendUserMessage(..., { expandPromptTemplates: true })`; the handler calls `ctx.reload()`. The extension file is `<CAFE_HOME>/extension/cafe.js`, which the daemon already points at its release on start. The conversation is kept.
- omp cannot: the same call reaches the model as a question, and its reload does not load extension code. The status line and a notification say to restart the session.

**A replacement that does not help must not loop.** `CAFE_RELOADS` in the environment counts attempts and survives both `execve` and an in-process reload. Attempt n waits min(5 min, 2 s · 2ⁿ) (first: at once); a successful registration clears it. This also covers a daemon that is older than the client or in the middle of an update, with no version comparison.

**pi older than the option.** An older pi would send `/cafe reload` to the model as text. The extension uses pi's exported `VERSION` and the first release with the option; below it, pi is treated like omp.

## What the person sees

- The hello gains an optional `replacesItself: true`. The daemon does not record such a refusal as a stale session, so `cafe doctor` and `cafe daemon status` name only sessions that need a person. The refusal text becomes "…; it loads the new version by itself" or "…; restart this session to load it".
- Sessions opened before this release do not have the code and need one last restart.

## Work in progress

`cafe update` drains first, so normally nothing is running. If an answer is running when the refusal comes, the process waits for it before it is replaced. That answer cannot be delivered (the daemon refuses the old protocol) and the Order ends by its ordinary timeout, as today.

`/cafe-barista off` closes the client, so a paused session is not refused until it is resumed; it is replaced then.

## Not doing

- Speaking two protocol versions: a permanent compatibility layer for a state that lasts seconds.
- A stable shim that loads the extension code itself: pi already has reload.

## Tests

- Client: an `outdated` refusal emits once and does not redial; other errors reconnect as before; no listener keeps today's behaviour.
- `replaceWhenOutdated`: waits for idle, stops first, passes argv, backoff from `CAFE_RELOADS`, cleared on connect.
- End to end: a fake older `session-host` is refused, replaced in the same PID and answers an Order through the same pipe.
- Extension: pi dispatches the command once and only when idle; omp and older pi only notify.
- Daemon: a self-replacing hello is not counted.
- Real pi in RPC mode (no model call): reload picks up a changed extension through a symlink.
