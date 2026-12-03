# OMP Cancellation Receipt Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans or superpowers:subagent-driven-development. Verify red before green.

**Goal:** Keep an exact OMP `ask` waiting snapshot without incorrectly instructing the requester to close the prompt.

**Architecture:** The protocol helper checks kind, Thread and Order. The daemon projects an optional positive flag into the cancellation receipt. CLI/MCP use the flag; Web uses the same predicate against the latest Order in the live view.

**Tech Stack:** TypeScript, Vitest, existing Cafe protocol and Web.

**Spec:** [v4-25 §6](v4-25-waiting-for-input.md#6-current-acceptance-for-pi-and-omp-293). Independent review confirmed the old receipt drops the prompt provenance and the Web checks only Thread identity.

## Global Constraints

No new acknowledgement or abort guarantee. No change to working/queued/idle state or deadlines. Older clients and daemon receipts remain compatible. No real model calls without separate approval.

## Review Focus

Same Thread, different Order; an unbound prompt; exact Pi custom prompt; exact OMP ask before host abort settles; a legacy receipt with no flag. Cover each in the cases below.

### Task 1: Exact cancellation hint

**Files:** `packages/protocol/src/index.ts`, `packages/daemon/src/daemon.ts`, `packages/cli/src/{main,mcp}.ts`, `packages/web/src/pages/Conversation.tsx`, `tests/{waiting-for-input,web-waiting-decline,cli}.test.ts`.

**Interface:** `isAbortableOrderPrompt(waiting: Pick<WaitingFor, "kind" | "threadId" | "orderId">, threadId: string, orderId: string | undefined): boolean`; optional `omitTerminalActionHint?: true` in `CancelWaiting`. Shared `cancelWaitingText(entry: CancelWaiting): string` preserves existing manual text without the flag.

- [x] Add daemon tests for exact OMP ask, different Order, unbound ask and manual Pi prompt. Add CLI tests for flagged and legacy receipts, and both-language Web tests for exact match, manual prompts and a detail response that lags the latest rendered turn.
- [x] Observe the missing flag in the daemon regression before implementation.
- [x] Implement exact matching and consume it in the receipt and Web without changing queue semantics. The Web outcome helper uses the existing neutral translated waiting text for the exact `ask` and hides an old cancellation line if a newer turn is rendered.
- [x] Run targeted tests and root and Web typechecks. The fake OMP host requests an abort, processes tool end, and replies to the next Order.
- [ ] A hands-off OMP terminal run and a Pi manual-close run remain distinct runtime acceptance checks.
