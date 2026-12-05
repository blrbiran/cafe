# Cafe K0 Exact Order Close Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Consolidate exact Order close selection and replacement projection before extracting the command commit boundary.

**Architecture:** Keep `Store` and the JSONL tail reader. Route close-specific reads through a named method instead of passing a predicate from `Daemon`; share the close/replacement view rule between that read and SSE. Keep the live `open` fast path and journal locator precedence unchanged.

**Tech Stack:** TypeScript, Node `node:sqlite`, Vitest.

**Spec:** [内核先行，受控切换权威](../specs/2026-12-05-cafe-kernel-consolidation-design.md), K0 only. K1–K4 have different acceptance and will get separate plans.

## Global Constraints

- JSONL remains authoritative; no new schema, migration, protocol, wire shape, authorization or startup change.
- No new public package export. No normal-start experiment or live home input.
- No new generalized `EventLog`, no path or offset in target storage ports. This change is an internal, still legacy-path-aware read, not a command commit seam.
- No change to `track`, `recover`, published event order, or existing interim/persisted state maps. Do not merge the two rejected experiments.

## Review Focus

- A replacement closes only the exact previous Order, and creates a virtual view that must never be appended to JSONL.
- Most recently appended matching evidence wins; timestamps do not order the journal.
- An absent close must not pick another Order's close; an absent journal stays absent.
- A historical close retains the recorded envelope, including source and actor; replacement retains those fields, changing only event, view ID and Order ID.
- The known-open fast path and live metadata before DB fallback stay in `Daemon`. SSE preserves its ability to emit unrelated events, finish on the selected close and synthesize the replaced turn once.

---

### Task 1: Exact close read and shared view

**Files:**
- Modify `packages/daemon/src/event-preparation.ts`: `orderCloseView(env: ThreadEnvelope, orderId: string): ThreadEnvelope | undefined`.
- Modify `packages/daemon/src/store.ts`: `Store.readOrderClose(file: string, orderId: string): ThreadEnvelope | undefined`.
- Modify `packages/daemon/src/daemon.ts`: delegate only the journal selection inside `closingEvent()`.
- Modify `packages/daemon/src/server.ts`: in SSE's replacement branch, reuse `orderCloseView`.
- Test `tests/store-order-close.test.ts`; retain and run existing `tests/until-closed.test.ts`, `tests/thread-paging.test.ts`, `tests/followup-recovery.test.ts`, `tests/order-authority-baseline.test.ts`.

- [ ] **Write the store test first.** Append a genuine `old` close, then a replacement `next` with earlier wall-clock time, then an unrelated close; additionally include a close on `next`. Assert that selection for `old` returns the synthetic `replacement:previous` cancelled envelope with replacement time, source and actor, that `next` gets its recorded close, and that an unrelated ID or nonexistent journal has no result. Assert raw journal reads contain no synthetic event. Add a case with a genuine matching close appended after a replacement to pin the opposite ordering. These expectations are literal, not generated with the shared helper.
- [ ] **RED:** `npm test -- tests/store-order-close.test.ts` fails because the exact read method is absent.
- [ ] **Implement the shared rule.** `orderCloseView` returns the matching genuine `order.closed` unchanged; a matching `order.replaced.previousOrderId` returns the existing cancelled view with the `:previous` suffix, preserving the envelope. Other events return `undefined`. `Store.readOrderClose` calls it from `scanBackward` and stops at the first defined result. Preserve legacy read behavior including parseable incomplete tails and skipping unparseable lines; no new scan or order sort.
- [ ] **Integrate.** Leave the existing live check and metadata lookup in `Daemon.closingEvent`. In SSE, use the helper only for the existing replacement branch, leaving stream lifecycle, `seen`, and terminal filtering unchanged.
- [ ] **GREEN:** `npm run typecheck && npm test -- tests/store-order-close.test.ts tests/until-closed.test.ts tests/thread-paging.test.ts tests/followup-recovery.test.ts tests/order-authority-baseline.test.ts`. Zero failures. Run whole suite and offline routing before integration; record any skips or baseline failures.
- [ ] **Review and record.** Code review independent of implementation, then record verified scope and remaining gates in roadmap and handoff. Verify diff, then commit and integrate only verified work.

**Rulings after independent spec review:** The previous draft plan is superseded. Whole-row replay parity was invalid for live heartbeat and changing address evidence. A target transition cannot replace startup reconciliation; it needs separate proof. The path-bearing `EventLog` and any write or authority changes are omitted rather than introducing wrappers whose semantics cannot transfer. The exact read keeps JSONL's historical scan cost; the later candidate has to measure and replace it.
