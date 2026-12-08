# Round 94 execution ledger (#319 v10)

Spec: [v10 master plan](../specs/2026-12-08-cafe-architecture-master-plan-v10-design.md) (§9: independent review, 3 CRITICAL / 7 IMPORTANT, all adopted). Order: read-only survey (three subagents + `perf-p99 --profile` + per-statement SQL timing) → spec → independent review → implement per phase → gates → interleaved A/B → merge.

## Phase A — performance (branch `round-94a`)

| Item | What | Evidence |
|---|---|---|
| A1 | `Store.appendEvent` returns the seq it assigned; the daemon uses it (replacement path keeps "last seq at projection time" because `finishTracking` appends nested events); `exportEvents` takes the last seq from the rows it reads. `MAX(seq)` per recorded event 5 → 1. `ensureImported` remembers the file signature it last saw the row agree with (still one `stat` per access) | per-statement timing: `MAX(seq)` 37,600 → ~7,500 calls per 480 orders |
| I3 | one export per Thread per commit (`exportsQueued`, cleared on any rollback); the per-append `syncExportLag` is gone (the export syncs the backlog, also on failure) | `export-lag`, `journal-core` |
| I1 | pre-existing bug fixed: SQLite rolling the whole grouped transaction back under a savepoint now fails stop instead of letting the next `group()` commit a fresh transaction and release frames of lost events | `group-commit` new case; mutation-checked (fails without the fix) |
| A3 | `net/batched-socket.ts`: the first frame to a daemon socket in a synchronous run corks it, `process.nextTick` uncorks — 20 frames → 1 stream write | `batched-socket.test.ts`; mutation-checked (20 writes unbatched) |
| A4 | `teams(only)` narrows rosters before building (Agent registration built every team); `lastActivityAt` without `Math.max(...spread)`; `emitDaemons` encodes once for every child; `evictCaches` cool-down floor; no subscriber `Set` when nobody subscribed; projection meta bytes come from the write (no `JSON.stringify(meta)` per event) | full suite |
| A5 | `pending_events` known-empty flag (stage → non-empty, remove/any ROLLBACK → unknown) skips two reads per event | `causal-reorder` (ADR-0009 gate); mutation-checked (forced empty fails it) |
| A6 | supervisor `syncStates()` cached by the file's stat signature, `structuredClone` per caller, cache dropped after a successful write | team/supervisor files 95/95 |
| A2 | cross-callback group commit: **not done** (review C3: breaks the fail-stop premise for non-gated side effects); kept as an experiment for a later round | — |

Gates: full suite 327 files / 1,942 passed / 2 skipped (one `direct-links` failure under full-suite load did not reproduce: 3/3 alone; 4-way stress of six multi-Host files × 2 rounds × 2: branch 15/16, main 15/16, the one failure on each side is the known `team-sessions` load flake).

Interleaved `perf-p99` (full shape: 10k history, 50 tabs, 3 Hosts, 480 orders), 3 pairs, external load 20–34:

| pair | arm | orders/s | round trip p50 | p99 | snapshot p50 |
|---|---|---:|---:|---:|---:|
| 1 | main | 67.5 | 158.3 | 252.0 | 264.7 |
| 1 | 94a | 84.1 | 129.0 | 204.0 | 196.6 |
| 2 | main | 71.2 | 151.8 | 241.7 | 236.8 |
| 2 | 94a | 89.1 | 120.0 | 187.7 | 199.2 |
| 3 | main | 66.9 | 163.8 | 288.7 | 246.5 |
| 3 | 94a | 82.8 | 126.9 | 218.6 | 202.5 |

All three pairs in the same direction: throughput +25 % (median 67.5 → 84.1), round-trip p50 −20 %, p99 −19 %.
