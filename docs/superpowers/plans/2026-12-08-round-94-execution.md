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

## Phase B — deletions (branch `round-94b`, by a subagent in a worktree; merged into `round-94c`)

| Item | Commit subject | Net |
|---|---|---|
| B1 | protocol 2 flag day: `PROTOCOL_VERSION` 2; `flushBackfillLegacy` and the Root's `thread/backfill` handler gone (the `backfill` dirty-set pull and the compat order relay stay — review C2); `replace` request field gone; `/api/health.protocolVersion` + CLI `requireProtocol()` once per process replaces the early feature gates (`requireFeature` kept for `caller-auth-v1`); `cafe update` and README say how to upgrade (review I5/I6) | +118 / −166 |
| B2 | leaf TOFU pin subsystem deleted (`cafe host pin`, `/api/tls/pins`, `checkPeerPin`/`pinnedIdentityCheck`/`defaultSanCheck`, `releasablePins`); config still accepts and ignores `security.tls.pins`; the SAN case moved onto production `linkOptions` (`tls-peer-pin`) | +64 / −382 |
| B3 | seven zero-reference scripts + `events-migration.ts` + `Store.importThread` | −1,154 |
| B4 | production functions only tests called (`computeHints`, `projectFollowupOutcomes`, `resolveMemberPath`, `resetJournalIoStats`, `lastAssistantText`, `visibleWidth`, `entryScriptOf`); `dictFor`/`getState` kept (only handle a test has on React-hook state) | +61 / −132 |
| B5 | Web legacy no-channels mode | +13 / −48 |

Gates on `round-94b`: full 326 / 1,931; routing:eval 67/67; web check+build; test:release.

## Phase C — dedupe (branch `round-94c`)

| Item | What | Note |
|---|---|---|
| C8 port | `@cafe/protocol/local-daemon`: pi/omp extension and connector SDK read `port` from config.yml (they hard-coded 4777) | real bug; `local-daemon-addr.test.ts` |
| C3 | `applyHostNames` (setHostIdentity/removeHostAlias), `updateLocalAgent`, `agentNameEdit` | |
| C4 | `rosterOwners()` / `rosterOwnerOf()` for 20 inline kv reads | no cache: tests write the kv directly |
| C6 | `Route.operator`: the dispatcher checks the operator credential; `/api/host/invites` no longer hand-rolls it | `operator-routes.test.ts` (mutation-checked) — no test covered the refusal before |
| metaOf | 44 `metas.get ?? store.threads.get` | |
| C2 | `bindOrderRelay(peer, accept, deliver)` + `eventsSincePage` shared by Root side, uplink, direct link | survey estimated −150; real shared part ≈ 40 lines — `hostIdentity`/`teamUpsert`/`teamRemove` rules genuinely differ by role |
| C8 names | `@cafe/protocol/names` (alias/host label) for CLI + Web | |
| C8 upload | `@cafe/protocol/artifacts` `uploadAttachment` for CLI, MCP, pi (MCP/pi now send the MIME type) | connector uploads bytes, separate API |
| C8 loopback | `isLoopbackHost`/`isLoopbackAddr` for nine client copies (pi now auto-starts a Daemon at `::1`) | Daemon's socket check unchanged (I7); Web keeps its `.localhost` rule |
| not done | C1 `hostRoute` (each site carries different failure/strict/broadcast logic — an indirection without savings), C5 `OwnerAuth` (≈4 lines), C7 supervisor `RetiringGroups` (≈10 lines), C9 S4/S5 services | recorded, low value |

## Phase D — tests

D1: `useCleanup()` (138 files) and `tempDir(cleanup)` (46 files): −490 lines net. D3 TLS renewal merge not done (three different entry points; merging only saves headers and costs file-level parallelism). D5: the two 5 s sleeps the survey flagged are inside background Barista handlers, not test waits.

## Totals and final gates (round-94c vs main)

- `git diff --shortstat main`: 219 files, +1,673 / −3,247 (packages +670/−850, tests +834/−1,297, scripts −1,090; the + side includes this spec, this ledger and new tests).
- Gates: typecheck; full 328 files / 1,936 passed / 2 skipped; routing:eval 67/67; web check+build; test:release 19/19.
- 4-way stress, six multi-Host files × 2 rounds × 2, interleaved: branch 16/16, main 15/16 (known `team-sessions` load flake).
- Interleaved `perf-p99` full shape (pair 3 discarded: both arms fell to ~20 orders/s under an external disturbance):

| pair | arm | orders/s | rt p50 | rt p99 | snapshot p50 | list p50 |
|---|---|---:|---:|---:|---:|---:|
| 1 | main | 69.1 | 156.2 | 248.3 | 251.5 | 212.3 |
| 1 | 94c | 85.5 | 125.8 | 213.5 | 201.1 | 194.7 |
| 2 | main | 71.3 | 147.4 | 235.4 | 236.2 | 211.9 |
| 2 | 94c | 88.7 | 116.9 | 185.6 | 202.5 | 168.2 |
| 4 | main | 61.8 | 169.1 | 308.8 | 260.5 | 267.5 |
| 4 | 94c | 84.8 | 124.4 | 187.5 | 213.7 | 197.4 |

## What the profile says next (for the next round, needs the owner)

After phase A, SQL is ≈ 2.1 s of a 6.8 s window (COMMIT 0.9 s = 4,238 commits). The JSONL export does synchronous file I/O on the event loop: `open` of each new Thread file ≈ 0.3 s, `writeBuffer` ≈ 0.32 s, LRU `close` ≈ 0.08 s (≈ 10 % of CPU). The two remaining levers both touch a decision: cross-callback group commit (review C3: non-gated side effects vs fail-stop) and whether JSONL stays a continuous mirror (ADR-0003) or becomes an on-demand export.
