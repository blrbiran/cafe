# UI Publication and Browser Live Consolidation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep UI semantics while eliminating redundant publication view derivation and healthy-start HTTP requests, and report a known Live replay gap.

**Architecture:** Derive the existing publication payload only when an authenticated UI set needs it. Use the existing WS handshake and HTTP bootstrap, and use the existing ring to replay once per reconnect from the predecessor cursor; keep Live presentation timestamps separate from cursor order.

**Tech Stack:** TypeScript, Vitest, actual loopback WebSocket for server publication; deterministic transport stub for browser boot/replay.

**Spec:** [Publication](../specs/2026-12-06-ui-publish-single-projection-design.md), [Web Live](../specs/2026-12-06-web-boot-dedup-and-gap-design.md).

## Global Constraints

No authority, protocol, replay API or UI authorization changes. Keep HTTP-only fallback, per-channel paging, draft and localized presentation. Do not claim end-to-end bandwidth, native socket queue, or latency improvement from call counts.

## Review Focus

- Zero UI connections: zero journal reads for UI projection; no lazy mirror cleanup.
- No projection: no `meta` field on the wire.
- Refused or stalled initialize: fallback fires once, no lost HTTP bootstrap.
- Late or stale history response: cannot regress cursor or restore stale connection state.
- Ring miss: snapshot does not clear the Live notice; later rows can still arrive.

### Task 1: Publication fan-out

**Files:** `packages/daemon/src/daemon.ts`, `tests/ui-publish-projection.test.ts`.

**Interfaces:** `publishRecordedEvent` and `Methods.threadEvent` keep existing shape and order.

- [ ] Test with real `kind: ui` peers and a non-replay-triggering late report on an exact clarification fixture. Count `findLastEvent` on the publication, including 0 peers and 3 peers, and assert exact state from all received frames. A heartbeat without a projection carries no `meta`.
- [ ] `npm test -- tests/ui-publish-projection.test.ts`: old loop fails the three-peer count, unguarded hoist fails the zero count.
- [ ] Guard the hoist by `this.uis.size`; no cross-publication cache or serialization change.
- [ ] Run that test plus `tests/clarification-restart.test.ts` and commit the verified slice.

### Task 2: Browser bootstrap and ring replay

**Files:** `packages/web/src/store.ts`, `packages/web/src/pages/Live.tsx`, `packages/web/src/i18n.ts`, `tests/web-store-boot.test.ts`.

**Interfaces:** `start()`, `refreshStore()` and `api.eventHistory(after)` keep signatures. `State.eventsGap?: true` denotes potentially incomplete retained Live rows on this page, not a claim about Thread history.

- [ ] Pin healthy initialization, one HTTP fallback on early close/refusal or 1.5 s timeout, successful replay with a newer live delivery by transport order (timestamp may be older), old sockets/late replay, and ring miss followed by a snapshot. Use fake timers and controllable responses; assert IDs and exact request counts.
- [ ] `npm test -- tests/web-store-boot.test.ts`: old store duplicates start requests and does not flag a ring miss.
- [ ] Move ring replay from generic refresh to successful WS reconnect; retain the predecessor cursor if another disconnect interrupts replay. Guard completion by current socket. Merge replay into bounded event list without replacing a newer live cursor. Keep explicit notice until this page reloads; a fresh Thread snapshot has no Live evidence.
- [ ] Run boot, paging, task status and event suites; run root and Web typecheck and Web build. Commit after review.
