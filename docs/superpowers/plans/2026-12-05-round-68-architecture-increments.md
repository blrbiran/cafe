# Cafe Round 68 Architecture Increments Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Share delivery-route selection facts and freeze a reusable JSONL Order baseline for #319/#321.

**Architecture:** Reuse the existing Daemon’s route candidates without replacing authentication. Exercise the ordinary installed server and managed Agent client first; make the event publish boundary explicit without promising atomicity from a mixed JSONL/SQLite write.

**Tech Stack:** TypeScript, Vitest, Node WebSocket, SQLite metadata and JSONL.

**Spec:** [Reachability](../specs/2026-12-04-reachability-rule-design.md) · [Order baseline and seam](../specs/2026-12-04-event-commit-seam-design.md)

## Global Constraints

- Private scratch roots and fake execution only; no real model, protocol bump, production authority change or release selector.
- Do not merge `round-65-event-index`. Do not touch external issue ledger.
- Do not claim candidate or device power-loss evidence from a JSONL run.

## Review Focus

- A cached route must not stand for a recipient ACK; test dead target in the same child pairing.
- Offline Root is not owner offline; run the existing orphan mirror suite.
- Resumption must retain the same principal and exact old Order; baseline tests wrong caller explicitly.
- An appended event is not rolled back by projection failure; directly inspect the journal in the fault test.
- Pure extraction must not move fan-out relative to tracking, recursive events, or replay of staged dependencies.

### Task 1: Clarification route and regression

**Files:** `packages/daemon/src/daemon.ts`, `tests/escalate.test.ts` or a dedicated `tests/clarification-direct.test.ts`.

- [ ] Add a test with a Root and two children: send a human-owned Order, publish a protected clarification while Root is up, confirm its exact closing evidence on the owner, stop Root, and assert the original Agent receives the actual answer. Add stale-address and attempted recovery controls where the real topology permits. Run it against the old code and require a reachability refusal, not a setup failure.
- [ ] Implement private `hasOrderRoute(host: string): boolean` and `hasOrderRecipientRoute(agentId: string, host: string): boolean`; preserve all non-route filters. Reuse the latter for replacement and clarification; if real topology requires other nontrivial changes, revise the spec before doing them.
- [ ] Run `npm test -- tests/escalate.test.ts tests/clarification-restart.test.ts tests/direct-links.test.ts tests/orphan-mirrors.test.ts` and the new file if separate. Require green and obtain independent code review before commit.

### Task 2: Trace the real Order and the old journal failure boundary

**Files:** New `tests/order-authority-baseline.test.ts`; `packages/daemon/src/daemon.ts` only for mechanical boundary changes proven safe.

- [ ] Start real HTTP/WS on scratch, use `managedAgentResumeStore`, bind runtime observations to exact `orderId`; check queue and receiver receipt independently, ACK with claim still false, then claim before executing. Cancel a different Order without executing; send follow-up and check old result across same-home restart with resumed Agent and wrong-caller denial.
- [ ] Test a pre-append failure and a post-append projection failure in a scratch fixture. Assert observed response, journal presence/absence and whether publication happened; document caller mutations that remain under JSONL. Candidate atomicity is explicitly deferred.
- [ ] If safe, extract `publishRecordedEvent` with the existing effect order unchanged. Do not widen into code-path selection, a candidate backend or a general rewrite of old recovery.
- [ ] Run baseline plus `tests/intake-recovery.test.ts`, `tests/result-closure.test.ts`, `tests/assignment-receipt-recovery.test.ts` and a code review. Record any unproven or postponed seam item.

### Task 3: Independent measurements and delivery

- [ ] If the main changes are verified, extend the isolated measurements to real HTTP and/or prove a net test-fixture consolidation. Report scope, sample count, nonempty-result checks and no candidate speed ratio.
- [ ] Typecheck, full suite, rules routing, isolated Web build and installed-package smoke. Verify the resulting tree, update the roadmap/handoff, show the diff and commit only round files. Merge to main and push the verified tree without force as authorized; no production migration.
