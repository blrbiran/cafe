# Order Closure Annotation Implementation Plan

> **For agentic workers:** Apply test-driven development to the reviewed CLI-only slice.

**Goal:** Show the number of linked tasks known to be open when the exact Order closed without calling it the current state.

**Architecture:** Share a pure wording helper between the CLI event timeline and the exact Order's follow result. Track the snapshot beside the event's Order ID. No change to durable state, collection, exit codes or wait policy.

**Tech Stack:** TypeScript, Vitest.

**Spec:** [Order result lifecycle](../specs/2026-12-12-cafe-order-result-lifecycle-design.md).

## Global Constraints

No additional API reads. No inference of current progress from closure history. Keep ordinary replies, exact Order selection, unrelated reports and plain terminal exit behavior.

## Review Focus

A previous turn's close cannot leak into a later turn. The closure snapshot is a local lower bound. A known matching report removes the need to recommend following an outstanding report. `--json` is additive or unchanged.

### Task 1: CLI annotation

**Files:** `packages/cli/src/context.ts`, `packages/cli/src/follow.ts`, optional small helper `packages/cli/src/order-close-note.ts`, `tests/cli-follow.test.ts` or a focused new test. Read before touching `groups/core.ts`; this slice does not expand daemon result fields.

- [x] Add `tests/cli-order-close-annotation.test.ts` for a close with `linkedOpen: 2`, a prior turn and a matching report.
- [x] Run the focused test before the helper exists; verify the missing annotation is detected.
- [x] Implement annotation for matching closes with positive counts. Preserve the exact Order in follow and cancellation advice.
- [x] Verify the CLI follow, ownership and rendering tests; review the diff before the commit.
