# Cafe Module Consolidation Baseline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a reproducible isolated list workload and remove independently verified dead code without changing live contracts.

**Architecture:** Use the unmodified list and projection paths over a scratch metadata database; keep speculative optimizations out of startup and request handling. Retain existing independent tests for the observable behavior behind removed wrappers and duplicate cases.

**Tech Stack:** TypeScript, Node >=22.19, node:sqlite, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-04-cafe-module-consolidation-design.md`.

## Global Constraints

- JSONL remains the event authority. No protocol, permission, startup, data migration, or external ledger change.
- No live benchmark data, network listener, model call, or caller-provided home.
- Batch projection, indexes, SSE lifecycle, and Order replay are separate releases with their own gates.

## Review Focus

- Invalid or enormous fixture arguments stop before creating a database; Task 1 verifies both.
- A truncated or empty list cannot silently look fast; Task 1 asserts exact boundaries and total counts.
- The query count is prepare calls, not statement executions or VM cost; Task 1 reports that explicitly.
- Removal of inactive Web helpers does not remove backend routes or required Web imports; Task 2 checks references and build.
- Leaf reuse and `list|ls` remain protected by retained cases; Task 2 runs those cases independently of the deleted tests.

### Task 1: Scratch metadata baseline

**Files:** Create `scripts/perf-lists.ts`.

**Interfaces:** `node scripts/perf-lists.ts [200,2000]` prints one JSON document with engine/platform, fixture scope, sample count, median/max milliseconds and per-sample SQLite prepare counts. No product API additions.

- [ ] Confirm zero, non-integer and above-20,000 sizes fail with a readable error before creating scratch state. Run `node scripts/perf-lists.ts 20001` as a negative check.
- [ ] For known persisted rows assert `countThreads === N`; newest page boundaries and 3 visible replies; channel `ops` count `ceil(N/3)` and sum `N`. Run `node scripts/perf-lists.ts 200,2000` sequentially. Check the cold daemon metadata-cache population (empty, although repeated reads are warm), not a cold SSD.
- [ ] Report only observed scoped measurements; exclude snapshot JSON serialization, networking, real Order intake and durability from claims.

### Task 2: Independent mechanical deletions

**Files:** `packages/daemon/src/tls/store.ts`, `packages/web/src/{api,format}.ts`, `tests/{cli,tls-san-coverage}.test.ts`.

**Interfaces:** None added; the HTTP routes and live formatting functions are unchanged.

- [ ] Check no references to `readPendingHostKey`, `relTime` or `AgentStats`/`api.agentStats`; keep the `/api/agents/stats` handler.
- [ ] Remove only the duplicate leaf-reuse and Barista help cases. Keep the equivalent TLS lifecycle case and the table-driven CLI help case including Barista.
- [ ] Run `npm run typecheck`, `npm run check --workspace @cafe/web`, `npm test -- --maxWorkers=1 --reporter=dot`, `npm run routing:eval` and the isolated Web build and installed release gate. Require real command exit status and counts; do not pipe through a command that masks failures.
- [ ] Review scoped diff; record remaining gates and status in `docs/handoff/handoff.md`. Stage named paths only; never include pre-existing untracked files. Keep #319 and #321 open.
