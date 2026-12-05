# K1b Recovery Baseline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the three legacy restart failure traces independently reproducible.

**Architecture:** Real loopback HTTP and an isolated daemon; break the actual current-row write, then reopen the same home. Compare strict byte evidence with read and restart outcomes.

**Tech Stack:** TypeScript, Vitest, Node `DatabaseSync`, Cafe JSONL.

**Spec:** [K1b recovery baseline](../specs/2026-12-05-k1b-recovery-baseline-design.md)

## Global Constraints

- No product changes, new writer, protocol fields or production startup changes. Only test-owned temporary homes and synthetic payloads; no model calls.
- Observe persisted state independently of the in-memory cache, before and after stop. Do not present graceful restart as power loss or a crash drill.

## Review Focus

- A pre-append exception must fail the exact-byte assertion.
- A graceful-stop flush must fail the persisted-row assertion before restart can hide it.
- A different close or accidental replacement must fail exact IDs and original prefix assertions.
- Same text without LF must not get falsely accepted by the forward cursor; include the LF positive control.
- An unused publication observer must fail the normal original creation positive control.

---

### Task 1: Characterize the three restart limits

**Files:** Create `tests/k1b-recovery-baseline.test.ts`.

**Interfaces:** Use `startDaemon`, `barista`, raw HTTP, Store readers and a separate read-only SQLite connection for `threads`. No production hook. `scratch()` returns a test-owned home; `post(addr, body)` uses one synthetic owner key and a request deadline.

- [ ] Write parameterized `first` and `follow-up` tests. Control: normal HTTP created is published; done first turn is persisted and has exact result. On target creation capture actual append, throw `fixture: K1b current-row write` before its `putThread`. Compare byte prefix and exact LF line, HTTP error, one hit, no creation publication. Assert persisted prior/null both before and after stop. Reopen; expect unchanged bytes and row, no durable route/assignment/close for new Order, and old result unchanged for follow-up.
- [ ] Add LF/no-LF controls from held open, actually routed Order. Rewrite only the fixture journal after stop. Check forward offset and reverse result by original ID; reopen and assert exact failed reason and close; assert original byte prefix plus LF at recorded boundary. No mock production readers.
- [ ] Run `npm test -- --maxWorkers=1 tests/k1b-recovery-baseline.test.ts`; expect observed legacy limitations, not a failing default suite. Counter-check removal of the injected throw through a fixture toggle and verify target assertions fail (do not enable the toggle in the default suite).
- [ ] Run focused baseline, authority and follow-up tests, then full suite; send result for independent code review. Show diff and commit only test and docs for this slice.
