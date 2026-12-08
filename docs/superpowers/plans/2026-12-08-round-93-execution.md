# Round 93 execution ledger (#319 events/journal core)

Spec: [events/journal core](../specs/2026-12-08-events-journal-core-design.md). Order of work: measure (commit counter) → spec → independent review (1 CRITICAL, 6 IMPORTANT, all adopted) → implement → gates → interleaved A/B → merge.

| Stage | What | Evidence |
|---|---|---|
| Measure | `tests/commits-per-event.test.ts`: 27 commits for 7 events (3.86/event) on a warm local round trip | counting gate |
| Core | `Store.transaction` savepoints, `afterCommit`, cached transaction control, pending export watermark; `writeRecordedEvent` one transaction (not `order.replaced`); publication guard | `tests/journal-core.test.ts`, gate: 11 commits, event path exactly 1 per event |
| Tests | Four crash-simulation tests now throw after the commit (`consumeRecordedEvent`); `complete` assignment-append arm behaves like `unwritten` | full suite 324 / 1,934 |
| Perf | Interleaved `perf-p99 --quick`: no regression; end-to-end gain within noise; SQLite control+write share 32.0 → 29.3 % of the measured window | handoff Round 93 |
| Not done | `/api/settings` closing (premise false — options in worker-credential spec §7); `pending_events` retirement question | user decision |
