# Exact Order Result Evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the second same-file `readOrderEvents` from the two authorized WS result readers.

**Architecture:** Keep public `orderResult` as a result-only view over a private read operation. The private operation accepts previously authorized `ThreadMeta` for optional decline projection, reuses its events only when file and Order match, then returns separate result and declines.

**Tech Stack:** TypeScript, Vitest, Cafe real HTTP and WS.

**Spec:** [Exact result evidence](../specs/2026-12-05-exact-result-evidence-design.md), independently reviewed.

## Global Constraints

- No authorization, storage, protocol or result shape changes. Keep the private raw event sequence out of HTTP and WS return objects.
- Do not replace `taskOrderMeta` or alter current/historical sorting or Root catch-up.

## Review Focus

- Unauthorized and out-of-scope requests remain hidden.
- Old Order IDs do not read new declines.
- Decline addresses preserve original authorized metadata fallback; unavailable/started remain distinct.
- Different file after Root catch-up cannot supply original authorization scope's declines.
- HTTP/Root result shape still excludes declines and internal evidence.

---

### Task 1: Share same-journal result and decline evidence

**Files:** `packages/daemon/src/daemon.ts`, `tests/order-authority-baseline.test.ts`, `tests/observer-read.test.ts`.

**Interfaces:** `readOrderResult(threadId, orderId, declinesFrom?: ThreadMeta)` is private. `orderResult(threadId, orderId)` unwraps its `result` and exposes no declines. Both WS readers use optional `declinesFrom` only after their current checks.

- [ ] Add spy assertions on real `readOrderEvents` after legal WS calls in existing Agent and Observer fixtures. Include declined follow-up and exact prior Order. Assert unavailable false/true semantics and unrelated Agent or outside-channel denial. HTTP must not have a `declines` key. Run these two actual suites; RED expects two exact scans instead of one.
- [ ] Move the existing body into `readOrderResult`; retain catch-up before current events read. Bind authorized WS result and declines to the original journal; if resolution before or after catch-up changes that journal, return not_found for both fields without another file read. Derive `declines` using exact same mapper and authorized meta. Leave non-WS consumer wrappers and DTOs intact.
- [ ] Verify those tests plus `v4-30-started`, and exact result/closure tests. Review diff, run full suite and typechecks. Include stated work-count change, no latency claim.
