# Slow SSE Reader Baseline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Demonstrate the legacy notification writer's behavior when a real loopback client pauses reads.

**Architecture:** Use a scratch daemon, actual `http` response stream and synthetic in-process notification burst. Observe the real `ServerResponse.write` return and `writableLength`; continue to use the real socket and restore the observation spy on exit.

**Tech Stack:** Node HTTP, Vitest, Cafe's test daemon.

**Spec:** [Slow reader proof](../specs/2026-12-05-sse-slow-reader-proof-design.md), independently reviewed.

## Global Constraints

- No product edits, external network, actual journal writes for the burst, protocol changes or production data.
- This first baseline proves queued writes for `/api/events`. It does not complete Thread-follow replay, snapshot recovery, reliable Host backpressure or release memory acceptance.

## Review Focus

- Prove TCP connection and SSE listener are installed before pushing.
- A capped burst must really execute and drive `write(false)`; otherwise do not infer congestion.
- Ensure spies target only the specific paused stream; do not suppress the real write.
- Dispose URL listener, HTTP streams and daemon even after an error.
- Distinguish Node `writableLength` from kernel socket queue, RSS and tail latency.

---

### Task 1: Legacy notification queue evidence

**Files:** `tests/sse-slow-reader-baseline.test.ts`.

**Interfaces:** `startDaemon` in loopback with discovery disabled; `http.get('/api/events?baseline=paused')`, pause on the connected frame; spy the real `ServerResponse.prototype.write` and capture false count and writable high water for that request. Release/cancel the test socket in `finally`.

- [ ] Write a bounded fixed-size published-event burst (no more than 8 MiB of payload), assert actual `write(false)` then continued queuing above the observed high water mark, count accepted event frames, and verify `/api/health` remains reachable. Include the connected marker and listener before burst; no presumption of healthy transport throughput.
- [ ] Run `npm test -- --maxWorkers=1 tests/sse-slow-reader-baseline.test.ts`. Record the observable result and hard budget; retain current behavior and leave snapshot recovery and backpressure for the next phase.
