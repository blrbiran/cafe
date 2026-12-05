# Managed daemon writer lease Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Establish exclusive ownership of a single local Home by the same release's managed daemons before K1b begins real command witnessing.

**Architecture:** A persistent, empty sidecar `daemon-lease.db` holds a SQLite `BEGIN IMMEDIATE` for the managed lifetime. `daemon.lock` remains the old PID marker for CLI compatibility; acquire it only under the sidecar lease. The business DB stays independent and all startup/stop paths release the lease after shutting down the objects they opened.

**Tech Stack:** TypeScript, Node ≥22.19 and `node:sqlite`, Vitest, real local subprocesses.

**Spec:** [K1b prerequisite proof, A only](../specs/2026-12-05-k1b-prerequisite-proof-design.md#a-写者互斥).

## Global Constraints

- Use a unique temporary Home under the test runner, no production setup/restarts, no LAN discovery, no model calls, no storage authority/wire changes. Do not register platform services; both launchers already select `daemon run`.
- Persist a 0600 sidecar; never unlink or replace it as part of release or recovery. File is a lock carrier, not another business DB. Scope: local Home and whole-Home aliases, supported filesystem, same release, no operator relocation while running. No claim for old writer fencing.
- Keep `daemon.lock`'s numeric PID and old live-PID refusal for current CLI and installed-service behavior. Do not require the daemon lifetime lease for the Connector CLI's short transactions.

## Review Focus

- Lookalike homes using distinct ports: a loser does not create defaults, log or business DB before ownership, even without any PID marker.
- Restart just after SIGKILL: the first holder dies before the successor starts; no deletion of its sidecar to manufacture a pass.
- Invalid startup config: failure preserves the original error and releases the lease/PID; repeat stop cannot release the successor.
- A malformed/unexpected sidecar path is an actual error before business state opens, not an opportunity to replace the file.
- A live CLI connector install/remove still creates/revokes its principal while real Order admission on the running daemon remains available.

---

### Task 1: Bind the lease to managed startup and shutdown

**Files:** create `packages/daemon/src/writer-lease.ts`, `tests/daemon-writer-lease.test.ts`; modify `packages/daemon/src/index.ts`, `vitest.config.ts` and the `noLock` call sites (`rg -n noLock tests scripts`).

**Interfaces:** `acquireWriterLease(home: string): (() => void) | undefined`; `undefined` only for a busy SQLite lease, other errors propagate; release is idempotent. Leave `runDaemon(opts)` and the `Running` shape unchanged apart from removing `RunOptions.noLock`.

- [ ] Write integration tests using the executable at `packages/cli/bin/cafe.js`: `rejects a contender before first config or business writes without a PID marker`, using a raw child holding the sidecar and a whole-Home symlink; assert non-zero exit/`already running`, no `config.yml`, `cafe.db`, or daemon log, and no PID on the rejected path. `allows a new managed process to serve after the first is SIGKILLed`, with a real owner and real contender using ephemeral ports; assert real listener, non-zero busy exit, exact exit signal and a successor back on HTTP health. `does not silently replace a sidecar alias`, assert sentinel contents unchanged and no business file. `releases ownership when config parsing fails`, using `runDaemon` twice on the same scratch and an explicit repair of the invalid test fixture. Include the existing replacement-daemon repeat-stop case in the focused suite.
- [ ] Run `npm test -- tests/daemon-writer-lease.test.ts tests/order-recovery-readiness.test.ts`; capture the old contender's larger side effect/error via assertions, not a hanging test or a mere port collision. Classify the test in Vitest's process group after adding it.
- [ ] Implement a per-home, separate SQLite connection. Create and verify the regular stable sidecar, use `BEGIN IMMEDIATE` with default zero busy timeout; distinguish the SQLite busy result (`errcode` primary code 5) from all other errors. Do not open `cafe.db` as part of the lock. Close the connection on all failed acquisitions and make release idempotent.
- [ ] Move ownership acquisition above `loadConfig({persist:true})`; enter existing PID-marker compatibility only after the SQLite lease. Make a single idempotent cleanup, including early failure, that stops discovery, Supervisor, Daemon and listener in the established order, then closes log and releases PID and SQLite lease. Preserve original startup errors. Remove `noLock` declaration and calls: each fixture already supplies a distinct scratch Home, or explicitly stops before reopening. Any actual shared fixture must demonstrate the conflict and use a distinct Home rather than reintroducing a bypass.
- [ ] Run the focused suite again; check repeat-stop and failed-recovery cases, and check `npm run typecheck`.

### Task 2: Prove coexistence with a real CLI Store writer

**Files:** extend `tests/daemon-writer-lease.test.ts`; reuse the existing Connector offline fixture or its scratch manifest contract (`tests/connector.test.ts`).

- [ ] Start the real daemon on an ephemeral port. Run actual Connector CLI install, exercise `POST /api/orders`, then remove and inspect the principal table independently before and after. Assert the installed principal's exact identity and revocation; the daemon is still accepting Orders, and installation did not generate journal payload. Do not weaken the test to an in-process Store call.
- [ ] Run the focused tests including `tests/connector.test.ts`, `tests/daemon-ownership.test.ts`, `tests/cli.test.ts`, and `tests/k1b-witness-proof.test.ts`; all should pass. Then run full `npm test`, typecheck, offline routing evaluation and isolated installed-package smoke because managed startup changed. Ask independent TypeScript/code reviewer to verify lock acquisition/release ordering, pre-marker and takeover tests, and Connector coexistence.
- [ ] Show the scoped Git diff and commit with required attribution. Handoff records only A's verified scope; B–D, old binary fencing, power loss and production cutover remain open.
