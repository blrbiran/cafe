# Cafe #321 Candidate Order Authority Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove a SQLite-authoritative local Order through the real Cafe server, owner state machine and durable Agent, in scratch only.

**Architecture:** First extract the local effect/commit boundary without changing the old journal behavior. A test-owned WAL implementation uses that boundary and the same real server. It is not chosen by ordinary startup and must not be reachable from the packaged CLI.

**Tech Stack:** TypeScript, `node:sqlite` (Node >=22.19), existing CafeClient/runtime queue, Vitest and fork/IPC.

**Spec:** `docs/specs/2026-12-04-order-storage-slice.md`. This is the next increment, not a cutover plan and not executed by the baseline implementation.

## Global constraints

- Same Host, Root and scripted durable Agent; explicit unicast, ordinary follow-up, cancellation, exact reads. Reject unsupported operations before mutation. No models, credentials, shared state, dual writing or profile changes.
- First writable authority stays in one DB; `NORMAL` default in the fixture, separately test `FULL`. Do not expose test wiring via environment or product configuration. Only a harness-created home can be started or resumed by the candidate.
- No SQL transaction spans `await`. Preserve owner and recipient proof, cancellation and historical read contracts. Keep inactive/unsupported paths wired to current storage in the release, not in the candidate.

## Review focus

- Real command accepted but response interrupted: original principal plus idempotency key yields one Order; changed request fails.
- Receipt written before Agent ACK or crash does not prove the runtime started. A claimed item does not restart its external work.
- Startup may bind a port before recovery; command admission and all delivery remain closed while critical recovery is incomplete, including after a storage failure.
- Conflict/torn JSONL must never be silently skipped. Import preserves old identities without trusting a legacy timestamp for causality.
- A baseline run proves only the old path; every candidate proof must independently assert active authority and successful entry into the intended crash point.

### Task 1: Freeze the external baseline and introduce a narrow seam

**Files:** `packages/daemon/src/{daemon,index,store}.ts`; `tests/intake-recovery.test.ts` and `tests/result-closure.test.ts` as references; new `tests/order-authority-baseline.test.ts` for one serial scenario shared by both arms.

- [ ] Record create/assignment/delivery/ack/runtime hand-off/close for a working and cancelled Order. Create follow-up with different text; compare each exact-ID read with the expected status/body. Require owner/resumed Agent identities and unrelated Agent denial after restart. Observe real receipts and the queue separately. Use readiness and worker-hand-off gates; no fixed delays for positive assertions.
- [ ] Trace and list every pre-commit mutation in the tested flow, starting at `createOrder`, `commitAssignment`, `recordEvent` and `cancel`. Inject failure at the candidate commit boundary; assert no successful response, notice, dedupe mark, in-memory projection or schedule based on the failed commit in that arm. Keep baseline behavior separately tested rather than claiming it has the target atomicity.
- [ ] Extract pure preparation of an event/projection change set from post-commit effects. Separate exact storage reads from the historical file locator. `runDaemon` gets an explicit internal test adapter only; do not add a CLI selector. Have the reviewed seam specify how normal journal writes preserve existing behavior and how candidate installation is provably exclusive before writing a backend.
- [ ] Verify untouched installed default behavior via targeted tests above, `npm test` and offline release smoke; no package may directly depend on the experiment.

### Task 2: Implement the owner transaction and one notification retry path

**Files:** experiment driver under `tests/fixtures/`, production commit seam from Task 1, candidate tests under `tests/`. Record interface and SQL identities in the Task 1 review before moving on.

- [ ] Implement durable `(principalId, idempotencyKey)` key and canonical request fingerprint. The first short transaction stores command identity, creation and resumable routing-needed state; no send/response before commit. Route outside transaction, then recheck open/current and commit route/assignment/data/outbox together. A crash that leaves routing needed can rerun routing, not recreate the Order or perform a delivery twice; caller retry attaches to the original result or in-progress state. A test-only fixed router makes this comparison deterministic.
- [ ] Use database-local monotonic sequence, `UNIQUE(eventId)`, exact lookup keys and canonical same-ID comparison. Persist cancellation and the exact close together and suppress obsolete outbox work within the cancellation transaction. Read older results by Thread plus Order; never fall back to latest. Rebuild only projections with independently conserved private payload, receipt and auth rows.
- [ ] Use stable assignment identity for both notices and durable receipt. Keep one owner retry source in the candidate. A missing receipt may cause the same notice to be retried; an ACK or process exit is not dispatch evidence. Gate command and job delivery on recovery readiness; a fatal replay error leaves the gate closed. Tests force real failure before commit and compare persisted and live outcomes.

### Task 3: Prove the process and data boundaries

**Files:** scratch process harness under `tests/fixtures/`, candidate crash integration tests, offline importer for the strict history fixture. It consumes the seam from Task 1 and persisted records from Task 2.

- [ ] Use actual commit callbacks for staged/committed barriers, and authenticated `order/receive` persistence for the receipt barrier. At runtime hand-off use the real `markDispatched` claim and a separate execution count. Parent confirms the target child is alive at each barrier, kills only that child, requires `SIGKILL`, then reopens the same fixture. Unreached barrier, missing reopen, or suppressed cancel must fail. Verify duplicate wire notices independently from duplicate runtime execution.
- [ ] Import frozen JSONL plus consistent SQLite backup read-only. Require file/line/offset on malformed records, conflict rejection across Threads, explicit proof for missing event identities, and stable dependency-preserving replay. Parity tests cover the same old reads as Task 1, plus re-import and projection rebuild with non-event facts unchanged. Exercise a negative torn-tail fixture with a bound on parser progress.
- [ ] Run the same scripted workload sequentially on baseline and candidate. Prove process-interruption semantics for each disclosed arm before comparing p50/p95/p99, load, memory/CPU/event-loop and bytes. Report FULL separately if the old arm has no comparable verified persistence. No release or issue closure based on the scratch result alone.
