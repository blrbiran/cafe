# K1b Isolated Restart Witness Proof Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Verify the narrow persistence and byte-classification algorithm outside the product writer.

**Architecture:** A test-only writer owns a new SQLite witness DB and serial JSONL fixtures; a parent drives explicit IPC barriers, kills only its own child, then opens a fresh reader/repair process. Use a temporary home distinct from `CAFE_HOME`, an independent SQL oracle and raw byte equality.

**Tech Stack:** Node `DatabaseSync`, TypeScript, IPC, Vitest.

**Spec:** [K1b restart witness](../specs/2026-12-05-k1b-restart-witness-design.md), independently reviewed; original behavior seen in the [baseline](../specs/2026-12-05-k1b-recovery-baseline-design.md).

## Global Constraints

- Isolated test fixtures only, no product import, data or daemon wiring. A synthetic current-row proof cannot authorize product K1b.
- No arbitrary journal paths outside the test-created home; one writer; bounds before reading/writing; do not consume or modify ambiguous tails.

## Review Focus

- A non-committed hint and early child exit must not pass any process-interruption verdict.
- A same-inode, equal-length prior-tail change is not zero-write or complete.
- A parseable missing LF and a zero-byte newly created unbound file are not complete/unwritten respectively.
- Interrupted repairs cannot lose the original key or duplicate a current row; repeat with an already applied result.
- Starting before loading hints, or loading conflicting/corrupt hints, cannot allow append or dispatch; hitting a full queue cannot evict a previous hint.

---

### Task 1: Bounded raw-byte classifier

**Files:** `tests/fixtures/k1b-byte-witness.ts`, `tests/k1b-byte-witness.test.ts`.

**Interfaces:** `prepareWitness(file: string, line: Buffer): ByteWitness` captures the original file identity and adjacent LF-framed anchor. `checkWitness(file: string, witness: ByteWitness): "unwritten" | "complete" | "unknown"`. `file` is supplied only by the isolated fixture; no production path or write APIs. Maximum 64 KiB per anchor and frame.

- [ ] Plan ruling: isolate and test the byte classifier first so a byte ambiguity cannot be obscured by IPC or SQLite fixture behavior. Exercise nonexistent/complete/unbound empty/truncated/no-LF, in-place equal-length prefix mutation, wrong frame and replacement inode, before any implementation.
- [ ] Run `npm test -- --maxWorkers=1 tests/k1b-byte-witness.test.ts`, expecting RED without the module; implement capped reads and exact matching, rerun GREEN. This alone does not meet the durable proof.

### Task 2: Test-owned witness and current-row oracle

**Files:** `tests/k1b-witness-proof.test.ts`, `tests/fixtures/k1b-witness.ts`, `tests/fixtures/k1b-witness-child.ts`.

**Interfaces:** `WitnessLab(home)` (only a test-owned home), `prepare(attempt)`, `append(thread, bytes)`, `settle(thread): disposition`, `ready(thread, phase)`. Retain original outcome in the completed row for key retries; do not treat completed history as pending.

- [ ] Test raw bytes and fresh DB snapshots at `prepared` and `written`. Conditions: first current row absent, previous closed current row preserved, complete LF uses original ID; two malformed tails remain fenced. RED fails without the candidate modules.
- [ ] Add bounded length and count controls (64 KiB per anchor/line, eight simultaneous hints), short reads/wrong bytes, exact SHA-256 of frame and previous line, matching file object, exact EOF. Test unavailable identity and same-size in-place prior-tail modification. Matching bind or no original file + still missing is required for `unwritten`; uncertain unbound zero-byte file stays fenced.
- [ ] Test pre-load write and dispatch refusal with an IPC barrier, scoped post-load gating, different key input conflict and unrelated scope. Crash repair pre- and post-projection, expect exactly one current row and reattempt same ID. Keep original bytes. Report isolated proof only.
- [ ] Run `npm test -- --maxWorkers=1 tests/k1b-witness-proof.test.ts tests/k1b-recovery-baseline.test.ts` and review. If any proof fails, record actual state and do not touch production writer.
