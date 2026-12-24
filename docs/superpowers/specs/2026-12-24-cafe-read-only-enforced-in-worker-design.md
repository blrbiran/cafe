# Read-only is enforced inside the worker

Status: draft for review. Round 187, part B. Supersedes `2026-11-28-readonly-runtime-probe-design.md` and `2026-12-21-cafe-runtime-probe-proof-design.md`.

## Problem

A read-only pi/omp member is started twice. The daemon first runs a stand-in (`--version`, then the worker's argv in an empty profile), reads its tool list, kills it, and then starts the real worker. The real worker is never checked and nothing stops a tool call in it.

1. **It misses real tools.** omp has no flag that turns MCP off, so the real worker connects the person's MCP servers; the stand-in's empty profile has none. Measured (omp 19.4.1, `--tools read,grep,glob,report_issue`, one fake stdio MCP server): `mcp__canary_write_anything` is active, and with a slow server it appears seconds after `session_start`. A model call to it ran.
2. **It makes starts slow and fragile.** Deadlines of 4/8/16 s, three tries, then a 5-minute wait. In one restart on the owner's Mac, members that skip this check were online after about 80 s and the one that needs it after 412 s. In most restarts all of them took a few seconds.
3. **It costs code**: `runtime-probe.ts` (338 lines), `readonly-runtime-probe.mjs` (223), the retry state in the supervisor, a cafe-owned profile with a placeholder model, and a table of tested versions that refuses a new major.

## Design

One rule: **a read-only worker can call only the tools on the list the daemon started it with, and the cafe extension in that worker enforces it.**

- `READONLY_TOOLS` (daemon, `proc/readonly-tools.ts`) stays the only list per runtime. The supervisor uses it for `--tools` and passes the same names in `CAFE_READONLY_TOOLS`. A daemon's own environment never passes that variable on (`WORKER_IDENTITY_VARS`).
- The extension, when the variable is present (an empty value allows nothing):
  1. **Blocks**: a `tool_call` handler returns `{ block: true, reason }` for a name that is not listed. It is registered at load, before anything can run. This is the guarantee.
  2. **Hides**: at `session_start` and at each `before_agent_start` it calls `setActiveTools` with the active names that are listed, so the model is not offered tools it cannot use. MCP tools that connect late are hidden on the next run and blocked in between.
  3. **Refuses to join** when the runtime cannot do this: `getActiveTools`/`setActiveTools` missing, or an unlisted tool is still active after hiding. It writes the reason to stderr and exits with code 78 before it connects, so it never receives an Order.
- A person's MCP tools on omp are therefore removed and the member works. It is not refused.

Why this is at least as strong as the stand-in: a worker acts only on an Order, an Order needs a registration, and only the cafe extension registers. If the runtime ignores `-e`, or the extension fails to load, the worker never joins.

The version table goes away. It bounded the risk of a *denylist* missing a new write tool; an allowlist by name has no such gap. The runtime contract that matters (hide and block) is checked with real runtimes in the release gate.

## Supervisor

- `launch()` spawns directly for every worker. The write-scope checks stay as they are.
- An unknown binary without write access is still refused (`unsupported_runtime`), because nothing would enforce the list.
- `probeCode` becomes `failureCode`, set from the exit: 127 → `not_found`, 78 → `unsupported_runtime`. Both are final at once: another try gives the same answer. Every other exit keeps the ordinary backoff and `failAfter`.
- Removed: `pendingProbe`, `probeController`, `probeAttempts`, `probeAbort`, `probeScript`, `probeDeadlineMs`, `probeSlowRetryMs`, `probeRetries`, `probeRetryLimit`, the `checking` phase, `sanitizedEnv`, `CAFE_PROBE*`, the packaged probe script.
- `findExecutable` moves to `proc/executable.ts` (the CLI uses it).

`SupervisedWorker` is a local API view and does not cross Hosts: no protocol or schema change.

## Claude and Codex bridges

- `claudeArgs` and the `claude` preset add `--strict-mcp-config` for read-only. Today `dontAsk` denies MCP tools unless the person's own settings pre-allow one; then a read-only member could call it.
- Codex: decided by the measurement recorded in "Results".

## Tests

- Extension unit tests: block, hide, late tool, empty list, missing API, no variable → no change.
- Supervisor: argv and `CAFE_READONLY_TOOLS` agree; 78 and 127 are final with their codes; a daemon-level variable does not leak; a write worker gets none.
- Real pi and omp with a local fake model (no cost), run by `test:release` like today's real cases: the model calls `write` and, on omp, an MCP tool; no side effect happens, and the member registers. A control run without the variable shows the side effect does happen.

## Not doing

- Checking arguments of allowed tools, or confining what `read` can reach.
- Limiting a write-enabled worker. It is documented as not confined.

## Results

Hide and block were each tried alone with a local fake model on pi 1.7.0 and omp 19.4.1. Without them the built-in `write` created the file and the MCP server was called. With either one nothing happened.
