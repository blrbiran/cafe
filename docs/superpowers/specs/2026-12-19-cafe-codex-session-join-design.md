# A Codex session in a Barista directory joins cafe by itself

Round 162. Status: rev.2 (independent review: approve after changes; every point adopted, see the review record). Ledger: #353 (延后 "Codex TUI 手工挂接保留：自动 plugin/hook 暂不做（接口稳定后再评估）").

## 1. Problem

A Claude Code session started in a directory whose `.cafe` is a Barista answers cafe questions with no extra step (the cafe Claude Code plugin). A Codex session does not: the person opens a second shell and runs `cafe barista start --dir <dir> --agent codex --tui`, and that command picks "the only idle session in the directory" — with two open it refuses and asks for `--thread <id>`, which the person has to dig out. When the Codex session closes, the Barista stays registered and looks idle; the next question waits 120 s for a pickup that never comes, then declines as unavailable.

#353 deferred automatic joining "until the interface is stable". Codex 0.176 now has stable `hooks` (`codex features list`: `hooks stable true`) with `SessionStart` and `SessionEnd` events.

## 2. What Codex does (measured, codex-cli 0.176.1, isolated `CODEX_HOME`)

- Hooks are declared in `$CODEX_HOME/hooks.json` (`{"hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": "…", "timeout": 5}]}]}}`). A new or changed hook is not run until the person trusts it: the TUI opens with "Hooks need review … 2. Trust all and continue"; the choice is stored in `config.toml` as `[hooks.state."<file>:<event>:<i>:<j>"] trusted_hash = "sha256:…"`, keyed by the hook's definition (the command string), not by the script it runs.
- `SessionStart` fires when the session's thread is created, i.e. at the person's first message (also for `codex resume`, then with `"source":"resume"`), not when the TUI opens. Its stdin: `{"session_id": "<thread id>", "transcript_path", "cwd", "hook_event_name": "SessionStart", "model", "permission_mode", "source": "startup"}`.
- The hook runs as a child of Codex's shared app-server daemon (`…/app-server-daemon/…/codex app-server --listen unix://`), not of the TUI: the TUI's pid is not reachable from the hook.
- `SessionEnd` (`{"session_id", "hook_event_name": "SessionEnd", "reason": "other"}`) fires when the daemon unloads the thread after the TUI went away: ~3 s after Ctrl-C, ~60 s after the terminal was killed. It did not fire for a TUI that stayed open (watched 2 min, idle). It cannot fire if the daemon itself dies.
- A queued question reaches a TUI through `thread/queue/add` (the path the TUI Barista already uses); a thread that no TUI holds never picks it up.

## 3. Design

### 3.1 Which sessions join (measured, not assumed)

`SessionStart` also fires for `codex exec` (`"source": "startup"`, the same as a TUI) and for the threads cafe's own app-servers start. Codex's supported thread metadata tells them apart (`thread/read`, measured): a TUI thread has `originator: "codex-tui"`, `codex exec` has `codex_exec`, cafe's headless Barista has `cafe`; subagent threads carry `parentThreadId`. **A session joins only when `thread/read` says `originator === "codex-tui"`, not ephemeral, no `parentThreadId`.** `CodexTuiEngine.tuiSession(threadId)` is that one rule; `CAFE_HEADLESS` stays as a cheap first filter.

### 3.2 The hook: cheap, never in the person's way

`hooks.json` gets one command for `SessionStart` and `SessionEnd`: `/bin/sh '<CAFE_HOME>/codex/hook.sh'`. Codex keys trust by that string, so it never changes. `hook.sh` is cafe's (`exec '<node>' '<cafe>/packages/cli/bin/codex-hook.mjs'` with `CAFE_HOME` set) and the daemon keeps it working: `cafe daemon run` calls `refreshCodexHook` next to `refreshClaudePlugin`, with the same argv rule (keep the written argv while its files exist, else write this process's). A node upgrade is repaired at the next daemon start with no new trust prompt.

`codex-hook.mjs` is plain Node with no imports beyond builtins (~30 ms, against ~200 ms for the full CLI). It exits 0 without doing anything when `CAFE_HEADLESS` is set, the event is not `SessionStart`/`SessionEnd`, `session_id`/`cwd` is missing, or no regular `.cafe` file exists in `cwd` or a parent (a prefilter only: the daemon decides identity). Otherwise it records `at` (its own start time, ms) and, for a start, its parent process (`pid` + `ps lstart`: Codex's shared app-server daemon, or the TUI itself when Codex runs it embedded), starts a detached `cafe codex session <start|end> --thread … --dir … --at … [--parent pid:lstart]`, and exits. That child's output is appended to `<CAFE_HOME>/codex-hook.log` (emptied when it passes 256 KiB).

The child, for a start, checks `tuiSession(thread)` (one short `codex app-server`, once per session) and stops there if it is not a TUI session. Then it makes sure the daemon runs and posts `POST /api/codex-session {event, thread, dir, at, parent?}`.

### 3.3 The daemon owns the rule

`POST /api/codex-session`: loopback only, a supervised write; `thread` must match `^[\w-]+$` (the `/api/baristas` rule). The answer carries the outcome (`joined`, `member`, or `reason`), which the child logs.

- **Order.** The daemon remembers the latest `at` per thread (bounded, 256 threads) and ignores an older event. Hook processes start in event order, so a late `end` after a `resume`, or a `start` delivered after its `end`, cannot win.
- **Identity.** `loadAgentIdentity(dir)`, the function a Claude Code session uses: no `.cafe`, not a Barista, or a team roster → `{joined:false, reason}`. The member's directory is the `.cafe`'s directory; workers are matched by the canonical `.cafe` path, so a manual worker started on a subdirectory or a symlinked path is the same identity.
- **start**:
  - no worker for the identity, or a failed one → start `{dir, agent: "codex", tui: true, thread, session: {parent}}`;
  - a joined worker on the same thread → nothing;
  - a joined worker on another thread → rebind (stop, start bound to the new thread). An Order in flight on the old worker declines as unavailable with `started: true` (the old TUI may still finish its turn);
  - any worker not started by a session (pi, omp, headless, a manual `--tui`, a team member) → kept, `{joined:false, reason:"a <agent> Barista someone started already serves <dir>"}`;
  - the person stopped this thread's member (`cafe barista stop`) → `{joined:false, reason}`; remembered for the life of the daemon. A new session joins again, as a new Claude Code session does; to stop sessions joining at all, `cafe codex uninstall`.
- **end**: stop the joined worker bound to exactly this thread; anything else is a no-op.
- **Gone without an end.** Joined specs are persisted like any start (a daemon restart keeps an open session's member). Each records its Codex parent; on restore and every 30 s the supervisor drops a joined worker whose parent is gone (`readProcessStart` differs) — a reboot, a crashed Codex daemon, an embedded TUI that died. A TUI that closes normally is removed by its `SessionEnd` (~3–60 s).

`cafe barista list` shows joined workers (`(joined from Codex session <thread>)`); `cafe barista stop --dir` stops them. `cafe barista start --agent codex --tui` stays the manual path.

### 3.4 Installing is one consenting step, like `cafe claude install`

`cafe codex install [--dry-run]` writes `hook.sh` and merges the two entries into `$CODEX_HOME/hooks.json` (default `~/.codex`; a symlinked file is written at its target): cafe's entry is the exact command above; every other entry is kept; an unreadable or invalid file is refused untouched; the write is atomic and keeps the mode. It says once: "Codex asks you to review the new hooks next time it starts: choose Trust all and continue. A session joins cafe at its first message." `cafe codex uninstall` removes cafe's entries and `hook.sh`; Codex's trust record is Codex's.

`cafe doctor`, when Codex is present: `codex-join` ok (installed / not installed, optional, `next: cafe codex install`) or warn (installed but `hook.sh` missing).

### 3.5 What is not done

- No automatic trust (it would bypass the review Codex asks for).
- Two sessions of one identity at once: the latest session is the member (one identity, one serial session).
- A `/cafe-team` Codex member keeps its launch path; a team member's TUI under an unrelated Barista `.cafe` would join as that identity (the hook sees the shared app-server's environment, not the TUI's) — noted, not handled.
- Sessions of other Codex front-ends (`originator` other than `codex-tui`) do not join.

## 4. Tests

- `codex-hook.mjs`: CAFE_HEADLESS, other events, missing fields, no `.cafe` upward → no child; a start spawns the child with thread, dir, `at` and `--parent pid:lstart`, and exits before it.
- `tuiSession`: `codex-tui` → yes; `codex_exec`, `cafe`, ephemeral, with `parentThreadId` → no.
- `POST /api/codex-session`: no `.cafe` / customer / team roster → `joined:false`; a subdirectory → worker for the `.cafe` directory; same thread twice → one worker; another thread → rebound; a manual worker (also on a subdirectory) → kept; end with the bound thread → stopped, with another → kept; end before start (older `at`) and a late end after a resume → ignored; a person-stopped thread → refused, a new thread joins; non-loopback → refused; bad thread id → 400.
- Supervisor: a joined worker whose parent is gone is dropped on restore and by the timer; a manual worker is never dropped that way.
- Install: absent / empty / foreign `hooks.json` keeps foreign entries; reinstall makes no duplicates; invalid JSON refused untouched; symlinked file written at its target; uninstall leaves foreign entries; `--dry-run` writes nothing; `refreshCodexHook` repairs a broken argv and keeps a working one.
- Doctor: the states.
- Real run (Codex TUI in tmux, isolated `CODEX_HOME` with the person's auth, an invalid model so no tokens are spent): install, trust once, first message → `cafe agents` lists the member; `cafe ask` → "nothing was done" with `modelNotFound`; `codex exec` in the same directory does not join; `/quit` → the member is gone within a minute.

## Review record

rev.1 → rev.2, independent subagent review, verdict "approve after changes". Adopted:
- C1 (a restored member of a session gone after a reboot/crash is a permanent phantom): joined specs record their Codex parent (pid + lstart); dropped on restore and by a 30 s check.
- C2 (`codex exec`, subagent and other threads also fire `SessionStart`): measured — exec does, with the same `source`; the rule is `thread/read` `originator === "codex-tui"`, not ephemeral, no parent thread.
- I1 (trust keyed by a command holding versioned node/cafe paths): the command is a fixed `hook.sh` the daemon keeps working.
- I2 (every Codex session anywhere started cafe): `.cafe` prefilter in the hook before any child.
- I3 (start/end out of order): per-thread latest `at`.
- I4 (identity rule restated): `loadAgentIdentity`, workers matched by canonical `.cafe` path.
- I5 (a person's stop undone by the next start): remembered per thread; a new session joins, as Claude Code does; `cafe codex uninstall` stops joining.
- I6 (rebind took over manual members): only session-joined workers are rebound or ended; in-flight Order on rebind stated.
- I7 (CAFE_HEADLESS unverified): no longer load-bearing — the originator check excludes cafe's own threads.
- M1–M3, M5 adopted. M4 partly: one append-only log emptied at a cap; the detached child stays (it needs the full CLI for the session check and auth).
- A `UserPromptSubmit` re-join was considered and dropped: persisted specs plus the parent check keep an open session's member across a daemon restart without a node start per prompt.
