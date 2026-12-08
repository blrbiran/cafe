# Round 96 execution ledger (#319 v12)

Spec: [v12 master plan](../specs/2026-12-08-cafe-architecture-master-plan-v12-design.md) — §1 measurements, §2.9 phase A as built, §3.8 second review, §3.9 phase B as built, §10 interleaved A/B. Order: page measurement → spec → independent review (`ecc:architect`, 2 CRITICAL / 10 IMPORTANT) → phase A → phase B design revised → second review (2 CRITICAL / 8 IMPORTANT) → phase B → gates → interleaved A/B → merge.

## Plan (owner: "按你的建议和顺序"; state files: one table per state, no in-memory copy)

| Step | What | Commit |
|---|---|---|
| — | Delete merged agent worktrees and the rejected round-65/round-70 branches (ids in `.git/worktree-backups-2026-12-08/deleted-branches-round96.txt`) | (git only) |
| §4 C1 | team-sessions flake root cause: product defect in follow-up responders (`late` replies, `turnResponders`) | `3a7e7de` |
| §1 | `perf-p99 --pages` / `--pages-save`, `scripts/sql-pages.ts` | `c910de0` |
| A6 | journal_export not written per append; mirror file from meta.file | `6ad9e55`, review I6 `9dc6c2a` |
| A5 | Root keeps no registry cache; child snapshot every 2 s | `9efe5b4` |
| A2 | one Order index on events; `+seq` for final answers | `83f668c`, review I3 `8f0b1b0` |
| A3 | partial thread indexes; recentThreads two statements | `4890002`, review I4 `8bfc592` |
| A4 | ten tables WITHOUT ROWID; rebuild under the writer lease | `be35370` |
| A1 | follow-up outcome decided at a failed close from events | `22edf8f` |
| §3 | daemon state files into cafe.db | `6f75b76`, stress fix `20027b4` |

## Gates

- typecheck (incl. scripts); full suite 331 files / 1,939 passed / 2 skipped, no unhandled errors; `routing:eval` 67/67; `authority-drill` 11/11; web check + build; `test:release` 19/19.
- Multi-Host stress (e2e, team-sessions, replication-cursor, root-failover, stop-during-replication, direct-links, team-roster-cas-child) × 4 parallel: after phase A branch 8/8 and main 8/8; after phase B 12/12 (one run before the `20027b4` fix showed an uncaught "statement has been finalized" after a test; fixed and rerun clean).
- `team-sessions` "routes to: <team>" × 6 parallel × 3: before the fix 2/18 failed, after 18/18.
- Interleaved `perf-p99` main ↔ branch: phase A 3 pairs +8–9% throughput; final 3 pairs +7–15% (spec §10).
