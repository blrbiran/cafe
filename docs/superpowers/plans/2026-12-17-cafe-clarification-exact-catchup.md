# Exact Clarification Catch-up Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A known-ID repair uses an exact publication pair and never hydrates a known incomplete or contradictory remote response.

**Architecture:** Keep `thread/linked-detail` and its `{events}` response; seek the exact question Order and read at most three candidate rows at the relay. Share one narrow event-pair check and recheck the original parent on the receiving Home after the RPC. This path is not a receipt or a general publisher.

**Tech Stack:** TypeScript, SQLite, existing Host RPC and three-Host Vitest fixture.

**Spec:** [Durable clarification acceptance](../specs/2026-12-17-cafe-clarification-acceptance-design.md), exact catch-up prerequisite.

## Global Constraints

Do not alter protocol version, ordinary replication, authorization, or writer floors. Legacy replies may carry extra events. Destination atomic write and receipt, discoverable inbox, and offline answer execution remain separate. Keep current answer and expiry diagnostics for locally retained questions.

## Review Focus

A matching creation without close; a close for another Order; a TLS old identity without a Host ID; a request naming the wrong question; parent deletion during the fetch; a destination retaining the creation after dropping a reused replication position. A retained close without its creation is inconsistent history and is not repaired by this path; an unrelated Thread with the same ID must not be advanced. Do not infer the publication from later answer attempts, broad history, or an old mirror.

### Task 1: Relay and accept the exact pair

**Files:** `packages/daemon/src/order-facts.ts`, `packages/daemon/src/store.ts`, `packages/daemon/src/daemon.ts`, `tests/clarification-direct.test.ts`.

**Interfaces:** `Store.readClarificationPublicationEvents(file, orderId)` reads only exact creation, replacement, and close candidates, rejecting a third row; no synthesized closure. `clarificationPublication(events, {threadId, parentThreadId, orderId?})` returns the matched `[creation, close]` or `undefined`. `catchUpClarification(parentThreadId, threadId, orderId?)` carries the expected question ID to upgraded relays; older ones may ignore it.

- [x] Inject incomplete and contradictory legacy Root replies at the `thread/linked-detail` response boundary of the existing three-Host fixture. On the destination's independently opened DB, assert neither ID exists after each invalid response. Keep the valid reply/known-ID positive control and verify both IDs. Check that a retained creation's opaque wire field remains unchanged and a second close on the relay is ambiguous.
- [x] Observed failures before each fix with `npm test -- tests/clarification-direct.test.ts -t missed-publication`: half input and colliding ID left a half question, then a stripped extension prevented repair of a retained creation, and a second close was returned as if it were unambiguous.
- [x] Implement shared matching of embedded and outer pair, parent link, distinct event IDs, publishing Host and successful close. On the relay, seek by `(order_id,type,seq)` with a three-row cap. On the recipient, validate the bounded legacy response without normalizing its raw wire fields, distinguish missing TLS identity from matching legacy plaintext, and re-read exact local parent/owner, asker delivery, deletion and any conflicting local halves. Feed the members in order into existing ingestion. The two writes are not a shared rollback unit and are not a receipt.
- [x] The final targeted run passed 79/79 across `clarification-direct`, `clarification-restart`, `order-facts`, and Web status; exact CLI answer passed 1/1. Project and Web type checks passed. Independent reviews found, and the follow-up tests reproduced, lost opaque fields, ambiguous relay rows, origin position reuse, close-first inconsistent history, and Thread collisions. Preserve opaque fields and valid payloads with absent replication position, reject ambiguity and inconsistent close-first/Thread collisions. A later write failure still has ordinary ingestion semantics; receipt activation needs its own atomic unit.
