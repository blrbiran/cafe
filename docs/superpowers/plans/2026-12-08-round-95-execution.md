# Round 95 execution ledger (#319 v11)

Spec: [v11 master plan](../specs/2026-12-08-cafe-architecture-master-plan-v11-design.md) (§9: independent review, 3 CRITICAL / 12 IMPORTANT / 9 MINOR, all adopted; §10: measurements and decisions). Order: read-only survey → spec → independent review (`ecc:architect`) → implement per phase → gates → interleaved A/B → merge.

## Plan (as approved by the owner: "按你的建议和顺序")

| Phase | What | Outcome |
|---|---|---|
| — | Drop six projection tables nothing reads (§3.4) | done, `725efc9` |
| P1 | JSONL one-way async mirror; daemon-only one-time import (§3, review C1/C3/I1–I5/I11/I12) | done, `a5718bf` |
| P2 | Daemon state files into SQLite (§4) | **not done** — premise was P3 (§10.3) |
| P3 | One write path + cross-callback group commit (§5) | **probe: slower 3/3 → not done** (§10.2) |
| §3.6 | `synchronous=FULL` cost | −14% median → NORMAL kept, owner to decide (§10.4) |
| extra | Duplicate `(thread_id, seq)` index, per-Thread mkdir (§10.5) | done, `6fc676d` |
| P4 | Identity/Teams services (v9 S4/S5) | deferred: v9 measured 33 external Daemon members for Identity (> the 15-dependency rule); Round 94 C3 already folded the duplicated rename/alias paths |
| P5 | Worker scoped token closed (ADR-0008 addendum); hygiene already pinned by `tests/worker-env.test.ts` | done (doc) |

## P1 details

- `journal-mirror.ts`: one run at a time; removals → heals → one batch by `events.rowid`; reads only while no transaction is open (review C1); file descriptors close only after in-flight I/O (C3); cursor never passes a delete's clamp (I1); tail check reads back to a complete line, truncates a torn tail, keeps an unknown file aside as `.orphaned-<ts>` (I2).
- `Store.startJournal()` (daemon constructor, writer lease): imports changed legacy files once (new events only; stored event wins), heals lagging Threads, kicks a backlog (I3–I5, I11). Old `journal_export` columns are kept, unused.
- Shutdown does not drain the mirror (§3.7): a drain in `runDaemon` cleanup shifted shutdown timing and exposed undici reusing the old daemon's keep-alive socket in restart tests; closing the server first made the daemon treat its Agents as gone. The backlog is written by the next start.
- `Store.logMessage` was never wired before (export failures were silent); it now goes to the daemon log.
- Tests: new `journal-mirror.test.ts` (14 cases; tail check mutation-verified); fixtures that wrote JSONL now call `store.importJournal(file)`; `export-lag`, `append-fds`, `append-io-cost` deleted; `authority-drill` checks "an external append is not imported".

## Gates

- typecheck (incl. scripts); full suite 326 files / 1,928 passed / 2 skipped; `authority-drill` 11/11.
- Interleaved `perf-p99` (full shape), main vs P1, 3 pairs: throughput 79.5/74.5/80.2 → 92.5/97.6/92.8 orders/s; round trip p50 130/139/133 → 114/108/114 ms; p99 242/305/225 → 190/171/198 ms.
