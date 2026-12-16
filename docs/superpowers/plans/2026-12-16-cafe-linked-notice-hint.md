# Linked Notice Hint Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Tell an authorized Customer how to send a separate linked Notice when the current exact Order is busy.

**Architecture:** Gate the suggestion using existing linked-creation authorization and exact explicit routing, with a bounded check in the busy Notice error path. Keep the command data safe to copy. Do not change admission or settlement.

**Tech Stack:** TypeScript, Vitest, Cafe CLI and isolated daemon.

**Spec:** [Linked Notice hint](../specs/2026-12-16-cafe-linked-notice-hint-design.md), revised after independent review.

## Global Constraints

Keep `thread_busy`. No automatic Notice, queue, protocol/schema change, or guessed remote recipient. Keep the exact check-before-retry message for all unsupported cases.

## Review Focus

Wrong requester, explicitly supplied destination or broadcast, old delivery to offline target, ambiguous local address, maximum depth, safe shell arguments, accidental channel change.

### Task 1: Expose an already-supported linked Notice only to its verified owner

**Files:** `packages/daemon/src/daemon.ts`, `tests/notice-close.test.ts`.

- [ ] Add a real isolated daemon test for the exact accepted owner, an acknowledged target in a named channel and an original Notice body that must not appear in the command. Assert the hint contains a separate Notice, exact IDs, canonical address, channel and placeholder. Re-submit as a separate linked Notice; assert its parent pair, destination, and original open Order unchanged. Cover a wrong key, explicit destination, broadcast, and disconnected member with no suggestion.
- [ ] Run `npm test -- tests/notice-close.test.ts`; expect the new case to fail for the missing action.
- [ ] Extract a predicate shared by linked creation and hint ownership. Use the existing explicit target resolution with just `from` and `to`. In the existing reject path verify exact local unicast work, one acknowledged recipient, existing direct delivery evidence, depth/channel, canonical address and safe IDs before showing the command. Else use the current error. Do not pre-create the separate Order.
- [ ] Re-run `npm test -- tests/notice-close.test.ts tests/team-sessions.test.ts tests/person-recipient.test.ts`, `npm run typecheck` and `git diff --check`. Review before merging.
