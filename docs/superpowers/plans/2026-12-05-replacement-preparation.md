# Cafe Replacement Preparation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Leave an active Order and its prospective replacement's blobs/private delivery data untouched while replacement routing or preflight is unresolved.

**Architecture:** Split attachment validation from movement and replacement proof preparation from staging. After the final asynchronous check, revalidate the prepared facts and stage them synchronously with the existing replacement writer. Actual append/recovery ordering stays unchanged.

**Tech Stack:** TypeScript, Node, Vitest, real loopback WS and the strict TLS fixture.

**Spec:** [K1b, independently reviewed](../specs/2026-12-05-order-intake-commit-design.md), current slice only.

## Global Constraints

- JSONL stays authoritative. No new startup write, schema, config or wire change, and no new successful-path historical scan.
- Preserve the old round until the same `order.replaced` is appended. Do not change post-append tracking, publication/replay, or durability in this slice.

## Review Focus

- An incompatible target cannot move staged uploads or leave assignment rows.
- Cancel/replace the prior turn during held preflight; the delayed request cannot write owner or delivery data.
- A different Thread claiming the upload before preflight resolves does not make it available to the delayed replacement.
- A live recipient whose authenticated Host binding changes while preflight is held cannot receive the stale payload.
- Valid replacement preserves exact predecessor close, target attachment and publication-before-send.

---

## Verification notes

- Ruling: use a serial focused suite and a complete normal-concurrency suite for this patch. The unmodified serial run's assertions all passed, but Vitest exited 1 because `clarification-direct` emitted an unhandled `connection closed` during teardown. The focused rerun including that file (89 tests) and the normal-concurrency full run (1,602 passed, 2 skips) exited 0; this does not diagnose or fix the intermittent teardown.
- Actual HTTP owner headers provide the private-ownership witness; WS separately verifies that unsupported strict replacement does not move the upload. First RED run caught six scenarios without altering the actual relay outcome. The offline package smoke exercises the isolated build and installation; it does not exercise online resolution.

### Task 1: Read-only preparation and validated staging

**Files:** Modify `packages/daemon/src/daemon.ts` (`createOrderInner`, `prepareAssignment`, `commitAttachments`); extend `tests/strict-assignment-relay.test.ts`.

**Interfaces:** `inspectAttachments(requested: Attachment[], threadId: string): StoredArtifact[]` reads and checks the same limits/paths. `moveAttachments(staged: StoredArtifact[], threadId: string): void` performs only the prevalidated moves/upserts. `prepareAssignment(order, agentId, variants, deadlineAt): { assignment: OrderAssignmentReference; order: Order }` computes the ID/hash and canonical payload, no writes. Local `stageOwner` closure uses the existing keys and updates `knownOrders` only when staging. No public API additions.

- [x] RED: extend the real strict rejection test with a scratch staged blob plus a spy on `putOwnerDeliveryData`: assert no assignment writes, no Thread association, original blob path exists, and prior is still working. Hold a valid preflight with a resolvable promise after the real check; while held verify no replacement writes, then claim the upload in a second Thread or switch binding/close the prior. Release and assert rejection; with no mutation, release and observe `order.replaced`, original exact close and new worker's attachment. Assert the original published replacement before first new delivery. Targeted run: `npm test -- --maxWorkers=1 tests/strict-assignment-relay.test.ts`.
- [x] Implement the narrow helpers. On ordinary orders call the original attachment wrapper and stage owner facts at the original place. On replacement run inspection only and prepare proofs, await preflight, then check stop/Peer/current/expiry/Host/payload and attachment wire metadata again. Only after predecessor lookup, move blobs and stage private/owner facts, subscribe and call the unchanged writer. No `await` in that last span.
- [x] GREEN: rerun strict tests and `tests/attachments.test.ts tests/followup-recovery.test.ts tests/host-assignment-relay.test.ts tests/order-authority-baseline.test.ts tests/caller-identity.test.ts tests/cli-follow.test.ts tests/cancel-cascade.test.ts`, root/Web typecheck, offline routing eval, the complete normal-concurrency suite (see ruling above), isolated offline release smoke and independent source review before commit.
- [ ] Show diff before commit, with evidence boundary recorded in the roadmap and handoff. No production restart unless idle/approved and the verified checkout is the actual daemon source; no authority or device change.
