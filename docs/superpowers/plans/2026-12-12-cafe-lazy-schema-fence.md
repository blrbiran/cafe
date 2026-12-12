# Lazy schema fence and collection release — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development or
> superpowers:executing-plans.

**Goal** Make a Home that committed `local-collection-v1` unopenable by older releases, make
automatic rollback refuse an incompatible downgrade, then advertise the capability. Spec:
[Lazy schema fence](../specs/2026-12-12-cafe-lazy-schema-fence-design.md).

## Task 1 — separate "highest readable" from "open target"

- `packages/daemon/src/store.ts`: `SCHEMA_VERSION = 13` (highest readable, printed by
  `cafe schema-version`); new exported `OPEN_SCHEMA_VERSION = 12`; `initialize` uses
  `this.migrate ? OPEN_SCHEMA_VERSION : SHARED_SCHEMA_VERSION` as the ladder target.
- `schemaStatus().target` reports `OPEN_SCHEMA_VERSION` (what a fresh open reaches), not the
  ceiling. Update `tests/versions.test.ts` and any health fixtures that assert the old meaning.
- Keep the `seen > SCHEMA_VERSION` refusal message unchanged.
- Tests: fresh home opens at 12; a simulated 13 opens without running any step; 14 is refused.

## Task 2 — bump atomically with the first policy event

- `Store.appendEvent`: after a new (non-duplicate) row is inserted, if the envelope's event body
  carries `collectionPolicy` and `user_version < SCHEMA_VERSION`, run
  `PRAGMA user_version = ${SCHEMA_VERSION}` inside the same transaction.
- Cover `order.created`, `order.routed` and `order.replaced`; replays and duplicates do not bump.
- Tests: local creation with policy → 13; rolled-back transaction → 12; replicated policy event
  via `appendEvent` → 13; a legacy event without policy → 12.

## Task 3 — one rollback preflight for both paths

- Extract `assertReleaseCanOpen(home, releaseDir, current: string)` in `packages/cli/src/update.ts`
  using the existing `diskSchema`/`targetSchema`/`compatibleBackup`; it throws `schema_unknown`
  when the target cannot be probed and `schema_too_new` (with the backup path) when
  `target < disk`.
- `rollbackLocked` uses it (same behavior, one helper).
- `applyUpdate`'s automatic fallback calls it before `switchCurrent(back)`; on refusal it does not
  switch, writes an apply-failed log entry, keeps the attempted release current in state, and
  returns `switched: true, rolledBack: false` with the schema error and backup path in `warning`/
  `error`.
- Tests: an on-disk schema newer than the fallback release refuses and keeps the new release
  current; a probeable unknown target refuses; existing explicit rollback tests stay green.

## Task 4 — advertise and document

- `packages/protocol/src/version.ts`: add `local-collection-v1` to `FEATURES`.
- `packages/cli/src/groups/orders.ts`: help text states that an acknowledged target may hold an
  explicit `collect: any` Order until its deadline and that using it upgrades the Home database.
- README (English + 中文) upgrade note: using local collection raises the schema to 13; older
  releases cannot open that Home; back up before upgrading.
- Tests: daemon advertises the feature; CLI sends the marker only when advertised; a Home with
  no policy event still serves legacy behavior.

## Task 5 — installed-binary evidence

- Build a pre-change release from `b7869aa` in a git worktree (shared `node_modules`), and the
  candidate release from the working tree; pack both with `scripts/build-release.mjs`.
- In an isolated Home: (a) candidate creates a policy Order, stop; (b) old binary
  (`daemon run`) refuses the schema-13 Home with the "newer than this cafe" message and writes
  nothing; (c) `cafe update apply` a candidate over the old release, fail its health check, and
  confirm automatic fallback refuses and names the backup; (d) explicit rollback also refuses;
  (e) restoring the pre-update backup lets the old release start.
- Record exact commands and outputs in the handoff. If any step cannot be run offline, record the
  gap instead of inferring it.

## Global constraints

- No protocol bump; protocol 7 stays. No new table. `#392` takes schema 14 if it ships.
- Do not change the old-writer refusal message (people and tests rely on it).
- Full suite once before merge with `--maxWorkers=2`; focused tests during development.
