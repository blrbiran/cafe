# Home Targets and Configuration Writes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep implicit local commands working until a pending port is applied; prevent Host name/config writes from erasing unrelated settings.

**Architecture:** Select the actual local listener from the existing hint and live Home proof, independently of the next bind configuration. Apply explicit config field edits against the latest disk state under a short per-Home lock, then publish runtime changes.

**Tech Stack:** TypeScript, node:sqlite sidecar lock, YAML, Vitest and isolated child processes.

**Spec:** `docs/superpowers/specs/2026-12-21-cafe-home-target-and-config-writes-design.md`

## Global Constraints

Protocol 10 and schema v14. No change to launch selection, explicit `CAFE_DAEMON`, or native definitions. No network waits under a config lock, no blind replay after a request may have reached a daemon, and don't overwrite users' saved settings on failed config changes.

## Review Focus

1. Own old listener with an unrelated/occupied new port must keep answering locally (#485).
2. Broken/stale hint and invalid desired settings aren't trustworthy proof of a listener or permission to start another daemon.
3. Replacing an instance invalidates a previous check; a `status` read never initiates restart.
4. Both online and offline names preserve earlier route labels, and arbitrary generic clearing of alias state is refused.
5. Unrelated pending/invalid config rows survive runtime writes; concurrent/failed writes don't undo newer accepted values.

### Task 1: One implicit local target

**Files:** `packages/cli/src/context.ts`, `local-management.ts`, `groups/setup.ts`, and targeted consumers such as `groups/web.ts`/`groups/maintenance.ts` if necessary. Tests: `tests/daemon-writer-lease.test.ts`, `tests/daemon-ownership.test.ts`, `tests/health-after-protocol.test.ts`, `tests/update-check.test.ts`.

- [ ] Modify the pending-port integration proof: `status` returns `running:true` with pending `port`; `threads --json` exits 0; the pid remains the one before save. Keep real restart/owned endpoint confirmation. Assert corrupt desired port leaves `status` running with config diagnostic. Run targeted tests and verify red on these assertions.
- [ ] Share candidate extraction (Home, live PID marker, endpoint record), validate against bound health, cache parallel confirmation only for a given target/instance, and resolve again only before dispatch when an intentional protocol restart or local instance switch changes the target. Keep old-daemon config fallback and local preview separate. For state inspection use probe, not protocol repair. No change to downstream clients explicitly given an endpoint.
- [ ] Test the pending port fixture through restart, external explicit target, foreign and uncertain local ownership, handover/drain, and transport probe behavior. Run focused Vitest files, typecheck and commit after review.

### Task 2: Config writes and names

**Files:** `packages/daemon/src/config.ts` (lock, current image, field mutation/receipt), `daemon.ts` and `index.ts` (runtime edits), `server.ts` (Web settings); `packages/cli/src/groups/{config,names,daemon,core}.ts` and `context.ts` (shared name mutation and config receipt). Tests: `tests/config-contract.test.ts`, `tests/config-keys.test.ts`, `tests/host-names-cli.test.ts`, `tests/identity.test.ts`.

- [ ] Add regressions: offline `config set displayName` refuses `bad@name` and retains the previous label on a valid rename; online it goes through verified local name editing. A runtime name save leaves pending `retention.days`, router config and persisted port unchanged; a second process while the lock is held cannot write; stale rollback preserves subsequent settings. Run and verify red.
- [ ] Implement one synchronous, short config edit guard in `config.ts`, with a crash-released sidecar lock and optimistic `FileImage` check for non-cooperating editors. Provide a named-path patch helper (path elements, not dotted interpolation of remote names), applying edits to raw current values; normal `setConfigValue` retains validation and returns config. Receive a file-image receipt for conditional rollback after definitive apply failure. Initialize defaults only when necessary. Existing guarded full replacement remains a separate administrative operation.
- [ ] Migrate runtime changes and Web settings, CLI renewal and grouped join writes to named edits, not overlays of the runtime config. Mutate the published names after disk success. Move the CLI name edit to reusable helper with explicit target handling; generic collection writes cannot wipe names. Keep current peer/route semantics and permission guard.
- [ ] Run focused Vitest for config and name scenarios, review startup and network configuration integrations, typecheck and commit after review.

### Integration

- [ ] Run the full suite and release gate on the integrated branch (including the older published package). Keep real child #474 and Pi/OMP native evidence separate; document any blocked verification explicitly. Show each stage diff before commit. Fast-forward local main, run targeted tests/typecheck on main, push only the authorized round with no history rewriting, verify CI and update the handoff.
