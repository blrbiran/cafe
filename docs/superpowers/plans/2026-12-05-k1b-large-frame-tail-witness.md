# K1b Large Frame and Tail Witness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove exact, bounded ordinary creation-frame witnessing under same-generation single-writer assumptions.

**Architecture:** `journal-witness.ts` is internal to the Store file layer. It binds a typed creation and immediate old frame to an exact inode and byte ranges, then classifies or writes using the same opened file. An isolated child commits a versioned reservation to a scratch SQLite database and exposes barriers for a separate process to reopen it.

**Tech Stack:** TypeScript, Node ≥22.19, asynchronous Node file handles, local hard links, SQLite and Vitest.

**Spec:** [K1b prerequisite B](../specs/2026-12-05-k1b-large-frame-tail-witness-design.md).

## Global Constraints

- Caller holds the Home lease and exclusive Thread scope across awaits. Keep production call sites, schema, wire, startup and legacy readers/writer unchanged.
- Version 1, 64 KiB chunks, 128 MiB per frame or adjacent record in this isolated candidate. Unknown preserves bytes. Use scratch homes only. SIGKILL proves a process boundary.

## Review Focus

- Test matching bytes on a different inode, a malformed record with a matching digest, changed old bytes, and a short/unterminated new tail on an existing inode.
- Test a new-file path conflict, a missing reserved inode and the published-empty state before append.
- Test offsets above zero and interrupted reservations, not just the easy empty-journal branch.

### Task 1: Build the internal byte boundary

**Files:** create `packages/daemon/src/journal-witness.ts` and `tests/k1b-strict-witness.test.ts`.

**Interfaces:** `prepareCreationWitness(file, env, stagedName?)` → `{ witness, frame, readBytes, peakReadBufferBytes } | undefined`. `inspectCreationWitness(file, witness: unknown)` and `appendWitnessedCreation(file, witness: unknown, frame)` → `{ state: 'complete' | 'unwritten' | 'unknown', readBytes, peakReadBufferBytes }`. `stagedName` is a `'.cafe-witness-'` prefixed basename opened exclusively by the caller in the same directory. The reservation is private to the Store layer.

- [ ] Write the focused cases for existing, empty, and first-file bindings, the failure controls in Review Focus, and unchanged bytes after refused append. Pin identity prefix with an ID mismatch and the original digest.
- [ ] Run `npm test -- tests/k1b-strict-witness.test.ts` and verify RED.
- [ ] Implement bounds and encoding, fixed-size scans and full preceding-frame digest, regular-file and current path identity checks, safe exclusive publish, and one-descriptor append.
- [ ] Run the focused suite and `npm run typecheck`.

### Task 2: Prove process interruption and large frames

**Files:** extend `tests/k1b-strict-witness.test.ts`, create `tests/fixtures/k1b-strict-witness-child.ts`, add the suite to the process group in `vitest.config.ts`.

- [ ] Capture a 1,048,576-byte HTTP request and a registered WS creation over 1 MiB via real scratch daemon. Compare the isolated writer to the exact original creation bytes. Count only B reads across short/long historical prefixes and a 16 MiB adjacent frame. Report input bytes, candidate read bytes, working-buffer bytes and event-loop sampling in milliseconds.
- [ ] Add a subprocess test with scratch SQLite reservation and IPC barriers. SIGKILL after confirmed reservation, after confirmed link without bytes, and after controlled partial or real complete append. Reopen in another child and compare exact identity and bytes. Test existing destination without overwrite, and retain legacy B negative controls.
- [ ] Run focused B, old witness and old recovery baseline tests. Review source and coverage independently, show the diff, and commit the accepted slice with attribution.
- [ ] Run full default regression, typecheck and offline routing for integration. Record evidence and limitations in handoff.
