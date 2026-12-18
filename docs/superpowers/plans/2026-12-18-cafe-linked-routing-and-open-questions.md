# Linked Routing and Open Questions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A clarification (and any linked child) reaches the requester's Home even when the Root cannot derive the parent, and a parent with an unanswered question reads "needs your answer" everywhere.

**Spec:** [Linked-work routing and open questions](../specs/2026-12-18-cafe-linked-routing-and-open-questions-design.md), independently reviewed (approve with changes; all applied).

**Constraints:** optional fields only; no schema or protocol version change; ordinary Orders write the same bytes; Round 148 catch-up stays.

### Task 1: Route from the creating event

**Files:** `packages/protocol/src/index.ts` (`Order.parentHost`), `packages/daemon/src/daemon.ts` (stamp in `createOrderInner`, hook implementation), `packages/daemon/src/store/thread-hosts.ts` + `store.ts` (hook receives the envelope), new `tests/linked-routing.test.ts`.

- [ ] RED: three-Host TLS; the Root prunes the closed parent under retention; the member escalates; the owner Home must commit the question with the member's event IDs and accept an answer.
- [ ] Stamp `parentHost` (creator Home of the parent creation, `eventHostId ?? host`) on the first turn of a new linked Thread only. One helper computes the creator Home for both stamping and `parentOrderHost`.
- [ ] Root hook: derived first; the stamp only when derivation finds nothing and the key is a known Host.
- [ ] GREEN; existing missed-publication modes (hook disabled) still exercise catch-up.

### Task 2: One open-questions rule, self-healing discovery

**Files:** `packages/protocol/src/index.ts` (`ThreadMeta.openQuestions`), `packages/daemon/src/services/thread-views.ts`, `daemon.ts` (answerable predicate, Root `questionIds`, background catch-up), CLI `thread-row.ts`/`groups/core.ts`, Web `outcome.ts`/`store.ts`.

- [ ] RED: parent with only an awaiting question reports `openQuestions: 1` (list/detail); answered → 0; a child naming a parent its asker never received → 0.
- [ ] RED: Root routing disabled; listing the owner's threads starts catch-up; afterwards the parent reports 1.
- [ ] Implement; local count overrides any Root value; Root returns `questionIds` from its pending-question set (one pass per request).
- [ ] CLI row/detail and Web bucket/outcome/merge tests.

### Task 3: Gates and commit

- [ ] Related tests, typecheck, Web check; multi-Host stress and write-page gate against `main` (Root relevance path changed).
- [ ] Commit per task.
