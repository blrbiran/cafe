# Plan: remembered agents (#461, #458) — Round 167

Spec: `docs/superpowers/specs/2026-12-20-cafe-remembered-agents-design.md` (rev.2, §7 wins).

1. Storage: `barista_last` in `STATE_MAPS`; daemon Store runs `stateSchema()` on every open.
   Test: drop `state_barista_last` from an existing Home, reopen as daemon, table is back.
2. Supervisor: `stop()` writes the stopped plain non-session worker's configuration keyed by its
   `.cafe` realpath; `remembered(dir)`; `stoppedAgents()` (prunes ENOENT only). `WorkerInfo.access`.
3. Server: plain POST resolves `agent` from memory when absent, the rest too when no option is given,
   then the existing validation; `GET /api/baristas/stopped`.
4. CLI: `barista start` prints the worker's actual runtime/access, drops the `--model`/`--tui`
   without `--agent` refusals, says how to change a remembered runtime on failure; `barista list`
   shows stopped agents; one `startAgentNext(target?)` for `cafe agents` and `cafe ask`
   (`no_online_barista`, `unknown_team`), text and `--json`; protocol `unknown_team` wording.
5. Tests per step (supervisor/API, old Home, CLI next step in barista/team/customer/no `.cafe`).
6. Docs: agents guides (en/zh), skill references where `barista start` is described.
