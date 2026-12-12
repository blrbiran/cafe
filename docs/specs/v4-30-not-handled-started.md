# v4-30: "Not handled" says whether the work started (r56)

Status: **rev.2** (2026-12-03). Owner decision r56: distinguish the two cases (round 55 left one label).
rev.1 was reviewed independently ("approve with changes"); folded in: the invariant below; a bridge's
"failed" is not always "launched" (each engine reports `started` on `TurnResult`); the session host uses
its own `current.started` for every decline; `serve`'s catch-all and the bridge's "bridge error" omit the
field; the asking model sees the note too (`describeThreadEvent`, delegated-child wake, `cafe_result`,
`order/result`, `observer/read`, MCP); "safe to send again" became "nothing was changed; send it again or
to someone else" (the same member may still be busy); the daemon copies `started` only with `unavailable`.

**Invariant:** send `started: false` only when the decliner can show nothing ran; `true` when it knows the
work began; omit it otherwise. A wrong `true` costs a needless look; a wrong `false` invites a double run.

## 1. Problem

An operational decline (`order.declined` with `unavailable: true`) reads "没能处理 / Not handled" on the
Web and plain "declined: <reason>" in the CLI. The label covers two situations whose next step differs:

- **Not started.** The member never began: the injected Order was not picked up (pi watchdog), it was
  queued behind a terminal dialog (v4-25, 120 s), the session shut down while it was queued, a bridge
  could not start the command, a session host did not take the question. Nothing was changed. The next
  step is "send it again" (or to someone else).
- **Started, then stopped.** The member began and stopped before an answer: a run aborted at the
  terminal or by cafe's headless dialog cap, a human took the run over, the run ended with no answer, the
  bridge's command failed or produced nothing, the session shut down mid-run. Files may have changed.
  The next step is "look at what it did before sending it again".

The decliner knows which case it is (the pi extension has `w.seen`; a bridge knows whether it launched
the command). The daemon does not, and must not guess ("provenance is recorded, not inferred").

## 2. Rule

1. `order.declined` gains an optional `started?: boolean`, recorded by the decliner only. Absent means
   unknown (older members, daemon-made declines, topic declines). It is meaningful only with
   `unavailable: true`; a topic decline never sends it.
2. The decline request (`order/decline`) and the client handle's `decline(reason, opts)` carry it; the
   daemon copies it onto the event and onto `meta.declines[]` (like `unavailable`).
3. Who sets what:
   - pi/omp extension: `started: false` for a queued Order (dialog timeout, shutdown), the watchdog
     and a dialog timeout of an injected but unseen Order (`!w.seen`); `started: true` from `finish()`
     (aborted, human took over, no answer) and for a shutdown of the current Order when `w.seen`
     (`false` otherwise).
   - Bridge barista (claude/codex): `started: false` for a queued Order at shutdown; otherwise the
     engine's `TurnResult.started` (claude: the process spawned; codex app-server: `false` before
     `turn/start` was accepted, `true` once a turn ran; codex TUI: `false` when nothing was queued or the
     queued item was withdrawn, `true` once its turn appeared, omitted when unknown). "bridge error"
     omits it.
   - `cafe serve` command barista: `true` for a command that ran (failed/no output; a missing binary is
     exit 127 under `/bin/sh`, which errs safe); the catch-all "could not run command" omits it; `false`
     for a queued Order at shutdown.
   - Session host (Claude Code / Codex sessions): `false` for "did not take the question" and queued
     Orders at close/stop; `current.started` (the plugin's `/started`) for error/interrupted/no answer
     and for the current question when the session closes. A lost `/started` POST can make a run read
     "not started"; the plugin aborts a still-queued prompt right after `turn.start`, so this is rare.
4. Display (only when `unavailable`):
   - Web, per decline (reply area kind label `declineKind`, step line `declineStep`): "没开始 / Not
     started", "开始后停止 / Stopped after starting", absent → "没能处理 / Not handled".
   - Web outcome line when every decline is unavailable (`unavailableText`, used by both the Feed
     outcome and the Conversation turn): any `true` → "开始后停止 · X 中途停下，重发前先看这条对话的记录";
     all `false` → "没开始 · X 没开始做，什么都没改；可以重发或换个人"; otherwise today's text.
   - Text for people and models (`declineStartedNote`): ` (not started: nothing was changed; send it
     again or to someone else)` / ` (it had started before it stopped: review the thread before
     sending it again)` after the reason. "Started" is the runtime's own report, not evidence that a
     tool ran or that anything changed — CLI `cafe thread`/follow, MCP, the pi/omp asker's reply and delegated
     wake, `cafe_result`. `order/result` and `observer/read` carry `unavailable`/`started` per decline.
5. No change to routing history (operational declines already do not count), to `taskStatus`, or to the
   closing of the Thread.

## 3. Compatibility

Optional field, absent on older Hosts and members: everything renders as today. An older daemon drops it
from the request (it builds the event from known fields), which degrades to "unknown". Events replicated
to another Host keep the field (the envelope is stored as received); an older Host ignores it, and every
Host rebuilds `meta.declines` from events with the same rule.

## 4. Acceptance

1. Protocol/daemon: a decline with `{ unavailable: true, started: false }` lands on the event and on
   `meta.declines[]` with `started: false`; `true` likewise; a decline without it has no field.
2. pi extension (fake pi): watchdog decline → `started: false`; dialog-queue decline → `false`;
   `finish(aborted)` with no text → `true`; human takeover with no answer → `true`.
3. Bridge barista: a failing command → `true`; session host "did not take" → `false`.
4. Web unit (outcome): the three outcome texts by `started`; CLI `describe` adds the two suffixes and
   nothing when absent.
5. Regression: topic declines unchanged; `skipped` declines unchanged; old Threads (no field) unchanged.
