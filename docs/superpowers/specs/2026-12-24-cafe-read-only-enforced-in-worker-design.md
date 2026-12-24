# Read-only is enforced inside the worker

Status: implemented in Round 187 after an independent review. Supersedes `2026-11-28-readonly-runtime-probe-design.md` and `2026-12-21-cafe-runtime-probe-proof-design.md`.

## Problem

A read-only pi/omp member is started twice. The daemon first runs a stand-in (`--version`, then the worker's argv in an empty profile), reads its tool list, kills it, and then starts the real worker. The real worker is never checked and nothing stops a tool call in it.

1. **It misses real tools.** omp has no flag that turns MCP off, so the real worker connects the person's MCP servers; the stand-in's empty profile has none. Measured (omp 19.4.1, `--tools read,grep,glob,report_issue`, one fake stdio MCP server): `mcp__canary_write_anything` is active, and with a slow server it appears seconds after `session_start`. A model call to it ran.
2. **It makes starts slow and fragile.** Deadlines of 4/8/16 s, three tries, then a 5-minute wait. In one restart on the owner's Mac, members that skip this check were online after about 80 s and the one that needs it after 412 s. In most restarts all of them took a few seconds.
3. **It costs code**: `runtime-probe.ts` (338 lines), `readonly-runtime-probe.mjs` (223), the retry state in the supervisor, a cafe-owned profile with a placeholder model, and a table of tested versions that refuses a new major.

## Design

One rule: **a read-only worker can call only the tools on the list the daemon started it with, and the cafe extension in that worker enforces it.**

- `READONLY_TOOLS` (daemon, `proc/readonly-tools.ts`) stays the only list per runtime. The supervisor uses it for `--tools` and passes the same names in `CAFE_READONLY_TOOLS`. A daemon's own environment never passes that variable on (`WORKER_IDENTITY_VARS`).
- The extension, when the variable is present (an empty value allows nothing):
  1. **Blocks**: a `tool_call` handler returns `{ block: true, reason }` for a name that is not listed. This is the guarantee. Both runtimes send calls made from inside another tool through the same hook, and refuse the call when a handler throws.
  2. **Hides**, best effort: at `session_start`, `before_agent_start` and just before cafe hands over an Order or a wake (omp can start such a run without `before_agent_start`), it calls `setActiveTools` with the active names that are listed. A failure costs a refused call, nothing else, so it never stops a member.
- A person's MCP tools on omp are therefore removed and the member works. It is not refused.

Why this is at least as strong as the stand-in: a worker acts only on an Order, an Order needs a registration, and only the cafe extension registers. If the runtime ignores `-e`, or the extension fails to load, the worker never joins. pi exits then; omp runs on with a notice, so `cafe barista list` and `cafe team status` point to the log of a worker that runs for a minute without registering.

The version table goes away. It bounded the risk of a *denylist* missing a new write tool; an allowlist by name has no such gap. The runtime contract that matters (hide and block) is checked with real runtimes in the release gate.

## Supervisor

- `launch()` resolves pi/omp to an absolute path on the daemon's PATH and spawns that for every worker. A relative PATH entry is skipped: the worker runs in the project, whose own `pi` must not be picked up. The write-scope checks stay as they are.
- An unknown binary without write access is still refused (`unsupported_runtime`), because nothing would enforce the list.
- A missing executable counts as one failed start, like any other: three tries, then `needs_attention` with `failureCode: "not_found"`. An update can be replacing it at that moment. Exit 127 has no meaning of its own (a missing `node` gives it too).
- `probeCode` becomes `failureCode`.
- Removed: `pendingProbe`, `probeController`, `probeAttempts`, `probeAbort`, `probeScript`, `probeDeadlineMs`, `probeSlowRetryMs`, `probeRetries`, `probeRetryLimit`, the `checking` phase, `sanitizedEnv`, `CAFE_PROBE*`, the packaged probe script.
- `findExecutable` moves to `proc/executable.ts` (the CLI uses it).

`SupervisedWorker` is a local API view and does not cross Hosts: no protocol or schema change.

## Claude and Codex bridges

- `claudeArgs` and the `claude` preset add `--strict-mcp-config` for read-only. Today `dontAsk` denies MCP tools unless the person's own settings pre-allow one; then a read-only member could call it.
- Codex runs MCP tools outside its sandbox and `approvalPolicy: never` does not ask. For read-only, the bridge reads `config/read` for the project and starts the thread with every configured server disabled, and `apps` and `plugins` off.
- `cafe serve --preset codex` runs on the same `CodexEngine` with a new thread per question (Round 188). A `codex exec` line could not leave the servers out. `serve` keeps its concurrency, `--timeout` and one-shot sessions.

## Tests

- Extension: block, hide, late tool, empty list, hiding fails, no variable → no change.
- Supervisor: argv and `CAFE_READONLY_TOOLS` agree; extra args cannot widen; a write worker gets none; a daemon-level variable does not leak; relative PATH entry; missing executable.
- Real pi and omp, run by `test:release`: a supervised member answers an Order from a local fake model that calls `write` and, on omp, an MCP tool. No side effect happens. The same Order to a member that may edit does have both effects.

## Not doing

- Checking arguments of allowed tools, or confining what `read` can reach.
- omp's Cursor provider reads MCP *resources* without `tool_call`. They are reads.
- Limiting a write-enabled worker. It is documented as not confined.

## Results

Hide and block were each tried alone with a local fake model on pi 1.7.0 and omp 19.4.1. Without them the built-in `write` created the file and the MCP server was called. With either one nothing happened.

Codex 0.176.1 app-server, one configured stdio server: a default thread starts it. `-c mcp_servers={}` leaves it enabled. A thread started with `config.mcp_servers.<name>.enabled = false` reports it as `disabled` and does not start it.

After the change, on the installed pi 1.7.0 and omp 19.4.1, a read-only member registered and answered in 2 to 4 seconds.

## What the review changed

Exit 78 for "cannot hide" and a special meaning for exit 127 were dropped: the first could stop a healthy omp member, the second is not always "not found". The absolute launch path and the hint for a worker that never registers came from the review.
