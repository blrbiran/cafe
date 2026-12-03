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

- [ ] Add tests: daemon receipt retains all waits; only exact `ask` produces the flag. The Web selector rejects other or missing Order IDs for suppressing the action. CLI compatibility shows manual text for legacy receipts and omits it for flagged ones.
- [ ] Run targeted tests and observe the missing flag/incorrect message.
- [ ] Implement exact matching and consume it in the receipt and Web without changing queue semantics. Use the existing neutral `WaitLine` in Web for the exact `ask` while it is still visible.
- [ ] Run affected tests, root and Web typecheck; verify the English and Chinese cancellation branches. A hands-off OMP terminal run and a Pi manual-close run remain distinct runtime acceptance checks.
- [ ] Review diff and commit if verified.
