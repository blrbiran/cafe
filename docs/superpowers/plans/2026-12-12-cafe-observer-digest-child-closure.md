# Observer Digest Child Closure Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Show a proven new child closure on a parent digest card instead of re-quoting the parent's old answer.

**Architecture:** Extend the existing indexed facts reader, verify the exact child link in the Daemon, and classify the evidence against the channel's existing cursor in its digest service. The shared protocol renderer presents the delta without changing the channel publisher or wake decisions.

**Tech Stack:** TypeScript, SQLite, Zod, Vitest.

**Spec:** [Attribute observer digest changes to child closure](../../specs/cafe-observer-digest-child-closure.md).

## Global constraints

One candidate point read and at most one exact child creation read per visible current parent. Do not mutate the database or add indexes, protocol enums, or wake policy. Keep structured reply fields and leave unresolved evidence absent.

## Review focus

Two separate digest ticks; mixed reply plus close; stale/cross-turn links; composite cursor ties; oldest first/backlog/restart still pass. Constrain SQL lookup to the existing `(order_id,type,seq)` index.

- [ ] Add an isolated two-child scenario to `tests/observer-digest.test.ts`: first show the parent reply, release each child separately, verify exactly that child closure becomes the displayed change and the old reply remains structured context; then deliver a fresh follow-up. Test missing or mismatched parent IDs through a distinct fixture where needed. Run before implementation.
- [ ] Add `latestChildClose(file, orderId)` to `packages/daemon/src/order-facts.ts`, selecting the newest close through `events_order_type_seq`. Wire `ObserverDigestsDeps.latestChildClose(meta)` in `daemon.ts`, verifying both parent keys from the exact locally available child creation. Do not touch the event fold.
- [ ] Update `packages/daemon/src/services/observer-digest.ts` and `packages/protocol/src/index.ts`: compare closure and reply timestamps with the same parent key and tick-start cursor; append `lastChildClosed` and optional `lastReplyIsContext`; render the child delta before returning for no reply. Keep structured reply fields.
- [ ] Verify observer/digest/subthread/facts regressions and `npm run typecheck`; review and show diff before commit.
