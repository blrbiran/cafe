# Cafe K1a Owner Assignment Commit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make one real owner command consume only a confirmed ordinary assignment append, including stale-preflight and interrupted-write handling.

**Architecture:** Prepare an ID-bound change in `daemon.ts`, revalidate it, and use the same JSONL writer and publisher as other events. Keep raw-byte verification in the legacy Store. Acknowledgement timers and delivery consume the confirmed result after publisher and dependent replay.

**Tech Stack:** TypeScript, Node `node:fs` and SQLite metadata, Vitest, existing HTTP/WS daemon fixtures.

**Spec:** [K1a independent-review revision](../specs/2026-12-05-owner-assignment-commit-design.md).

## Global Constraints

- JSONL authority, legacy external contracts, current release defaults. No schema, migration, protocol or live data.
- No file/offset in the command change set and no new successful-path historical scan.
- The started/retried clarification answer, replacement retry and all non-owner-assignment event handling retain their controls.

## Review Focus

- Append throws before a byte is written: same error, no new ACK timer, no publication or delivery; clarification still retries.
- Append throws after a full line: no outgoing attempt and the same assignment/event ID survives recovery of the in-memory proof.
- Unreadable or torn attempted append: fail closed within this tracking instance rather than minting a new ID.
- Host/close changes during held strict preflight: no new private row or assignment; stable preflight reaches commit.
- Synchronous consumer makes the assignment ineligible: no late ACK timer or dispatch; proof is visible to dependent replay.

---

## Execution evidence

- The original route failed seven owner-assignment assertions; after implementation all 44 related tests passed. A follow-up negative control caught replay of an already appended event ID, and the narrow read control caught a whole-row metadata load after preflight. Both went RED→GREEN.
- The final `npm test` run passed 266 files and 1,597 tests, with the two default installed-runtime skips. Root/Web typechecks and offline routing 67/67 passed. The isolated package installed from cache and passed smoke, including its read-only Pi/OMP probes; the build's large chunk warning and offline Discord fetch skip remain.
- Rulings: keep the existing clarification retry timer and recovery's locally tracked work; stay on the ES2023 fixture APIs; keep distinct record outcomes while only one strict consumer exists. The scalar turn check replaces whole-row decoding, not the legacy journal scan inside `appendEvent`. No storage schema or durability change.

### Task 1: One real prepare/commit/publish slice

**Files:** Modify `packages/daemon/src/daemon.ts` (`dispatch`, `commitAssignment`, `emitEvent`, `recordEvent`), `packages/daemon/src/store.ts` (legacy append observation), `tests/host-assignment-relay.test.ts` (owner cases); add `tests/store-assignment-append.test.ts` for raw evidence only if unit cases cannot be kept with the existing fault trace.

**Interfaces:** Use internal `OwnerAssignmentChange { order: Order; creationEventId: string; assignment: OrderAssignmentReference }`; pass only the value plus current `Tracking` into `commitAssignment`. Keep public `recordEvent(env, opts): void`; split its body into `writeRecordedEvent` returning an outcome and `consumeRecordedEvent` accepting a publishable result. The optional write witness holds only an `unwritten | appended | unknown` value; the legacy writer hands its already known `file, bytesBefore, env` to `Store.confirmAssignmentAppend(...)` only on an assignment append exception. The Store method returns the same union, without parsing unrelated history.

- [x] **RED — extend owner tests.** Spy on ACK and delivery without modifying real append. Assert `published === true` before new `armAck` on success. On each injected failure, check original error, no unpublished first delivery or ACK, distinct exact journal bytes, and re-dispatch: complete uses the original ID once, uncertain retains one attempted ID, pre-write accepts legitimate retry. In the torn case write a proper prefix of the intended line (even valid JSON without newline is insufficient). In held strict preflight compare a stable positive with changed Host binding or closed Order; no `putOwnerDeliveryData` assignment write, `order.assigned` or delivery for stale. Stage checked `order.dispatch-failed` just after original append from the exact target, and verify ordering and absence of first delivery for the target.
- [x] **Run RED:** `npm test -- --maxWorkers=1 tests/host-assignment-relay.test.ts`. New behavioral assertions fail on old code while old tests remain green.
- [x] **Legacy witness.** `Store.confirmAssignmentAppend(file: string, at: number, env: ThreadEnvelope): "unwritten" | "appended" | "unknown"`. `openSync`/`fstatSync`, compare changed length and exact bytes of the encoded envelope plus needed separator; read no more than the prospective record size plus one. Any error/partial/mismatch is unknown. Pass the already measured boundary only from the legacy writer. No read on normal append.
- [x] **Real producer and consumer.** Preserve other callers' sequence, skip/staging and seen behavior when extracting the record and consume methods. In `commitAssignment` revalidate using active tracking/creation, persisted current Order, target binding and exact hash/deadline after async preflight. On complete write remember original proof before consuming; after replay check active/pending/exact proof, then arm and deliver. When the writer throws, preserve error and write witness; if unknown hold the target, if appended preserve proof, if unwritten leave existing retry. Keep the strict failure callback from falling back after a confirmed/unknown append. Existing assignment readback uses same canonical hash and no ACK timer is started for a failed payload check.
- [x] **GREEN — focused plus compatibility gates:** `npm test -- --maxWorkers=1 tests/host-assignment-relay.test.ts tests/strict-assignment-relay.test.ts tests/clarification-direct.test.ts tests/order-authority-baseline.test.ts tests/order-recovery-readiness.test.ts tests/unicast-deadline.test.ts tests/store-event-auth.test.ts`. Require RED→GREEN, no test removals or timeout skips.
- [x] **Independent code review and whole release gate.** Verify all write/consume callers and no added hot-path journal full scan. Run `npm run typecheck`, `npm run check --workspace @cafe/web`, `npm run routing:eval`, `npm test`, and `npm_config_offline=true npm_config_audit=false npm_config_fund=false npm run test:release` in this worktree only. Record separate optional runtime skips and limits. Show diff before commit and include current session attribution.
