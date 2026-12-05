# Discord Known-Order Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Never discard an already identified Cafe Order because following it or delivering its reply failed.

**Architecture:** Persist the IDs first, retain a durable retryable `sent` state, and use the same per-context/event single flight for live messages and startup recovery. Once Discord is ready, its adapter can re-resolve an authorized channel absent from the new process's cache. Require the original Order's opening and closure in the observed reply stream before marking delivery.

**Tech Stack:** TypeScript, existing connector JSON outbox/atomic file replacement, HTTP/SSE, injected Discord.js, Vitest.

**Spec:** [Reviewed D consumer slice](../specs/2026-12-05-k1b-discord-result-recovery-design.md).

## Global Constraints

No external Discord, no daemon wire or persistence change, no blind retransmission of an unresolved request, no claim for lost initial response or older history outside the bounded SSE page.

## Review Focus

Cold restart without an inbound message to seed the cache; no acceptance of premature EOF or a close without an opening; stable nonce on retry; old failed entries that still have identities; writing JSON must succeed before it changes the in-memory outbox view.

### Task 1: Preserve and retry known orders

**Files:** `packages/connector/src/{discord-core,discordjs,state}.ts`, `tests/discord-connector.test.ts`.

- [ ] Add a real-daemon/fake-platform first send failure with cold restart through the real adapter using an injected Discord.js client and a channel cache miss. Assert exact IDs, same nonce, original POST count unchanged. Add no-close and close-with-no-opening cases at the stream boundary and verify persisted retry state.
- [ ] Run focused tests and observe old `failed` and premature delivery outcomes.
- [ ] Implement send-side binding and recovery; use `Outbox.markDeliveryPending` for follow failures, update outbox memory only for a successful save, and reset diagnostic on delivery. Shared single-flight by context/event is acquired before any awaits. Use an AbortSignal for runtime shutdown. Review missing-ID and current allowlist behavior.
- [ ] Verify focused Connector and daemon caller suites, review the diff independently and run full regression.
