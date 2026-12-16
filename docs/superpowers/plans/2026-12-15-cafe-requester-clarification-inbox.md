# Requester Clarification Inbox Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put outstanding questions for the exact original requester in their ordinary inbox, independently of the global Thread page.

**Architecture:** An owner-keyed, rebuildable clarification candidate projection. Durable ownership and acceptance come from existing exact events and owner digests; recipient reachability is evaluated live. Reads are scoped to the issuing Host and do not enroll a principal or create a key.

**Tech Stack:** Node SQLite, TypeScript, existing CLI/TLS and event projection code.

**Spec:** [Exact-run delegated stop, read-side disposition](../specs/2026-12-15-cafe-delegated-stop-design.md#independent-review-disposition). Reviewed follow-up scope: keyset pagination by original requester, without a joined scan of unrelated candidates or writes on ordinary Orders.

## Global Constraints

The owner digest is private and never appears in response DTOs or logs. The original owner credential must match the local exact parent creation/replacement and `human-owner:<parentOrderId>`; shared daemon token, role, Thread ID and `--as` are not owner proof. Use loopback/trusted TLS and `Cache-Control: no-store`. Preserve the ordinary history in the default inbox after pending questions; keep explicit `--as` filtering compatible. Completed answers are authoritative even before a turn update. Legacy daemon and incomplete local candidate coverage must be distinguishable from an empty verified inbox. Keep collection schema 13 as an independent capability gate. The migration/rollback compatibility proof below must precede product changes.

## Review Focus

Same display label with different keys and different owners in one Thread; many unrelated questions before a pending one; a sparse page with an unreachable roster member; missing evidence and slipped metadata; a deleted parent and rollout from a downgraded writer.

### Task 1: Prove projection, transition and cost in an isolated Store

**Files:** `packages/daemon/src/store.ts`, `packages/daemon/src/store/threads.ts` or a focused derived projection module, `tests/query-plans.test.ts`, existing schema and replay tests.

- [ ] Before adding a schema step, demonstrate a supported 12/13 predecessor/rollback matrix. Compare a scoped materialized pending index against an owner-first indexed join. Prefer the projection only where the existing stored facts cannot avoid scanning unrelated rows. No change that takes over collection's schema transition or silently adds writes to routine Orders.
- [ ] In a fixture, prove an exact-key query can page on `(owner_digest, created_at, child_thread_id)` and recover past a page of irrelevant/offline candidates. Verify `EXPLAIN QUERY PLAN`, same timestamp order, total candidate visits bounded per request, and ordinary Order commits/pages unchanged.
- [ ] Test candidate publication and removal in the event transaction, replay/rebuild from existing data, and stale/missing parent evidence. Use exact creation, close and recorded answer facts before projecting; preserve legacy plain delivery. A local manual tombstone and retention have different meanings. No projection based on the latest order of a parent Thread or ephemeral principal registration.

## Round 138 independent review disposition

The current `human-owner:<orderId>` key maps in the wrong direction; neither principal lookup nor the exact-parent child index can page all pending work for one owner. Prototype a private versioned `kv` range keyed by `(owner digest, fixed-width creation time, child Thread ID)` in the real Store, without claiming a new schema level. Use `scripts/check-clarification-inbox-index.ts` for an isolated shape/compatibility probe; it is not the projection implementation. Run alongside `tests/schema-fence.test.ts`. A real predecessor-package rollback matrix and write-cost gate are still required.

A local candidate must cite committed exact creation/replacement, delivery, question publication and its close. Exact committed acceptance wins even if a failed delivery is later reopened. During catch-up, park known incomplete candidates by exact fact, not display label or latest Thread turn; an expired/missing copy is not absence. A wholly missing remote publication has no local key to park. The current publication path has no durable receipt to the requesting Host and Root's child page is not owner-first. Initially only a clearly scoped local-evidence inbox is possible; never advertise a verified network-wide empty state. A projection-unaware 12/13 writer can leave stale keys even when the Store reopens. A rowid watermark must additionally be bound to log identity, as renumbering invalidates rowids without changing the events. Independent rebuild/coverage proof and explicit incomplete state precede a public endpoint. Do not attach a digest or a credential to a URL, cursor, or response.

A matching append watermark is also insufficient even when the log ID has not changed. The disposable Store probe writes a real publication, then a later unrelated event. A projection-unaware retention write removes the publication and leaves the candidate, log ID and `MAX(rowid)` untouched. Verify rebuild/reconciliation against the retained exact events. This probe does not establish predecessor-package or missing-remote coverage.

Bound work **after** the key seek. Reuse exact recipient checks with a request-scoped registry/roster lookup, building it at most once if needed; don't visit all agents or rosters for each candidate. Keep a fixed candidate page and vary unrelated registry size with missing/restarted askers in the integration work-count test. Exact durable fact reads and an empty filtered page each keep independent limits.

### Task 2: Integrate requester view and verify a complete interaction

**Files:** daemon/server read-side route and view, `packages/cli/src/{context.ts,groups/core.ts,groups/orders.ts}`, CLI/HTTP integration tests.

- [ ] Verify a sparse candidate page advances by the last scanned pair and reports remaining/incomplete coverage; offline then reconnected roster member appears again. Rows are selected by owner before page bound, and an already committed answer leaves the pending list.
- [ ] Add an authenticated pending read, then render it on default inbox ahead of the ordinary list. Read an existing local owner key without creating one, preserve `--as`, and degrade explicitly on an older daemon. Compose the existing exact `cafe answer` POST, without a parent child-list lookup or a new authorization path.
- [ ] Run focused real CLI tests with two independent requester Homes, two turns, first-page exclusion, a single exact reply and the post-answer inbox. Review source and verify the Store migration and write-cost gates separately.
