# One agent per `.cafe`; a final reply is the result (#469, #348)

Round 168. Status: rev.2 (independent review adopted, §5).

## 1. Problems (verified on `847f664c`)

**#469 and its class.** An agent's identity is its `.cafe` file: its name, its Agent ID, the remembered
configuration (`barista_last`, keyed by the `.cafe` realpath) and the Codex session join all find the agent
by that file. The supervisor's plain workers are instead found by their **exact directory**:

- `start()` refuses "already running" only for the same `spec.dir` (`supervisor.ts:785`). A probe started
  a worker in `proj/src` and then another in `proj`: **two processes ran the same identity**. The code's
  own rule is "one process owns one Cafe identity".
- `stop(dir)` stops only `spec.dir === dir` (`:1599`). From `proj`, `cafe barista stop` does not stop the
  agent running in `proj/src`, and the CLI prints `stopped` even when nothing stopped (`barista.ts:79`).
- `resumeOptions()` restores runtime/access/model/tui but not the directory, and the daemon starts in the
  request's `dir` (the CLI's cwd). A write-enabled agent started in `proj/src` and resumed from `proj` gets
  `proj` as its write scope: the scope silently widens (tester's #469). Resumed from a subdirectory, an
  agent started at `proj` changes its working directory.
- `awaitBarista(dir)` in the CLI looks for the worker by the exact requested dir.
- `cafe barista list` prints `--dir <s.dir>` while `cafe agents` / `cafe ask` print a plain
  `cafe barista start`: two commands for one resume.

**#348.** For an Order a person asked, pi's `cafe_reply({ finalResult: true })` sends the final reply and
then always sends `order.reported` with the same text (`pi-extension/src/cafe.ts:2304`). The same text is
stored twice (plus FTS) and `cafe thread` shows it twice. No other producer does this: an Agent-asked
final sends no report (v4-22), and Codex, Claude and pi's end-of-turn final never report. The report was
added on 2026-11-26 when it was the only way to project the task `done`; since 2026-12-09
(`finalReplyChildren`, `8303ce74`) the daemon decides "answered after the child work" exactly, by event
order. The extra report is now also wrong in one case: a final sent while a delegated child is still open
is followed at once by the report, so when the child closes later the task projects `done` instead of
`awaiting_report` (the child's result was never reported).

## 2. Design

### 2.1 One agent per `.cafe` (supervisor, one key)

- A plain worker records `cafe?: string` = realpath of the `.cafe` that `start()` already loads (no extra
  I/O). Its key is `cafe ?? spec.dir` (a directory without a `.cafe` keys by itself, as today).
  One private helper `keyOf(dir)` = `cafeFileOf(dir) ?? resolve(dir)` resolves a request.
- `start()`: a live (not failed) plain worker with the same key refuses with
  `<name> is already running in <its dir>` (the dir it runs in, which may differ from the request).
  A failed one with the same key is replaced. Team (`rosterDir`) workers are unchanged.
- `stop(dir)`: stops the plain worker whose key is `keyOf(dir)`, from any directory of the tree. The Codex
  session special case disappears (a joined member's key is its `.cafe` like any other).
- `stoppedAgents()` and `codexSession()` compare the recorded `cafe` instead of re-walking the tree per
  worker per call (O(workers) string compares, no `stat`/`realpath`).
- Restoring `barista_specs` goes through `start()`, so two legacy specs for one `.cafe` (possible before
  this round) restore the first and log the second as skipped; `save()` then persists one.

### 2.2 Resume includes the directory (one rule, daemon)

`resumeOptions(given, last)` keeps its single rule and adds the directory to "as last time":

- no runtime option (`agent`, `access`, `model`, `tui`, `thread`) → exactly as last time, **including
  `dir: last.dir`**;
- any option → exactly as given, in the requested `dir`; only the runtime defaults to the remembered one.

Remembered write access is therefore only ever restored together with its remembered directory: the
write scope cannot move or widen, by construction, with no second check. `--dir` (or the cwd) *locates*
the agent; it is not an option. To run the agent somewhere else, give an option (e.g.
`cafe barista start --dir proj --agent pi`). The start reply already names the worker's dir; the CLI
prints it and, when it differs from the request, says so in one line with how to change it.

If the remembered directory no longer exists the start is refused with
`<name> last ran in <dir>, which no longer exists; pass an option to start it here (e.g. --agent <runtime>)`
rather than falling back to the request (which could widen a write scope).

### 2.3 One resume command (CLI)

`resumeCommand(s, cwd)` in `start-next.ts` is the only producer of the resume command: plain
`cafe barista start` when `cwd`'s `.cafe` is the agent's, else `--dir <s.dir>`. `startAgentNext()` and
`cafe barista list` use it. `cafe barista stop` prints `stopped <n>` worker(s) or
`no agent of <dir> is running` (+ `next: cafe barista list`), JSON unchanged. `awaitBarista()` waits for the
worker the start returned (its `dir`), not the requested one.

### 2.4 A final reply is the result (#348)

Delete the automatic report after a person-asked `finalResult` (the `agentAsked` split goes away: every
final reply is sent once and the tool says "Final reply sent."). Delegated work that finishes later is
still reported through the existing explicit / wake paths, and the projection already says
`awaiting_report` until then. History is not rewritten and no display folding is added (finite old data;
a permanent rule for it is not worth it). Text-based dedup (rejected in Round 160) is not involved.

## 3. Compatibility

- No schema, no protocol bump. `/api/baristas` shapes unchanged. A new CLI on an old daemon keeps the
  old daemon's behavior (it is restarted on upgrade); an old CLI on the new daemon gets the new semantics.
- pi extension and daemon ship together. 0.1.5 predates the automatic report, so a mixed 0.1.5 network
  sees no new difference.
- Behavior change to note in the handoff: `--dir` alone no longer moves an agent's working directory.

## 4. Tests (each fails on the old code first)

1. Supervisor: start in `proj/src`, start in `proj` → refused, one worker; stop from `proj` → stops it.
2. Remembered: write agent in `proj/src`, stop, plain start with `dir=proj` → worker dir and write scope
   `proj/src`; reverse case (started at `proj`, resumed from `proj/src`) → dir `proj`; with `--agent`
   from `proj` → dir `proj`, read-only; remembered dir deleted → refused with the message.
3. CLI: `resumeCommand` shared by `startAgentNext` and `barista list`; `barista stop` with nothing running.
4. pi: person-asked `finalResult` → exactly one `order.replied`, no `order.reported`; a final sent while a
   child is open, child closes → `awaiting_report` (not `done`); the existing delegation test that
   reports after the parent closed still passes.

## 5. Independent review (rev.1 → rev.2)

No CRITICAL. Adopted:

- I1: the remembered directory must still belong to the same agent (`agentKey(last.dir) === agentKey(dir)`);
  otherwise the start is refused ("now belongs to another agent") like a vanished directory, and the
  suggested option repeats `--write` when the agent had write access.
- I2: `stop(dir)` also matches the worker's exact directory, so a worker whose directory got its own
  `.cafe` while it ran can still be stopped; memory is written under the key recorded at start.
- I3: the Web start always names the runtime (an option: "here, as chosen"); this also fixes the omp
  start, which sent a `bin` field the server rejects.
- I4: the unconfirmed-final message no longer tells the agent to repeat the text as a report.
- I5 (behavior change, documented): a person's `cafe ask` whose front door sent its final while
  delegated work was still open now keeps waiting for that work and its report (up to `--report-wait`),
  where it used to return at once with a report that did not cover the work.
- M7: the Codex session rules (`stoppedSessions`, no memory for a joined member) stay; only the matching
  changed. A refusal names a joined session and how to free it.
- M9: `--dir` help says it locates the agent; the CLI notes when it ran elsewhere and how to change it.

Not adopted: M8 (legacy duplicate specs; the skipped one is already in the restore log, and the state
could only arise from the bug being fixed), M10 (an unsupervised TUI session registering the same identity
is a person's own session, outside the supervisor; unchanged), M11 cross-Host test (the projection is the
same code on every Host; the existing cross-Home tests run in the full regression).

## 6. Branch review

No CRITICAL. Adopted: a worker still listed for the agent (one that gave up after a later start) is what
"last ran" means, ahead of the stop-time memory, so stale memory cannot bring back an older directory or
write access; `save()` keys plain specs by the agent key; `barista stop` wording; the "ran elsewhere" note
says options are exactly what you pass; Web `stopBarista` type; guide notes a subdirectory with its own
`.cafe` is a separate agent and the refusal when the remembered directory is gone or re-owned.
