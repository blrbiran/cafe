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
- Test `tests/store-order-close.test.ts`; extend the real replacement fixture in `tests/unicast-deadline.test.ts` to check one matching terminal event on both an open SSE stream and a fresh replay. Retain the existing paging, follow-up, recovery, and authority tests.

- [x] **Write the store test first.** Append a genuine `old` close, a replacement `next` with earlier wall-clock time, and then a recorded close on `next`. Assert deterministic exact selection by append order, a genuine close appended after a replacement, unchanged source and actor, missing IDs/journal, no inferred close for `next` before its recorded close, and no synthetic append. Expectations are literal, not generated with the shared helper.
- [x] **RED:** `npm test -- tests/store-order-close.test.ts` failed twice because the exact read method was absent.
- [x] **Implement the shared rule.** `orderCloseView` returns the matching genuine `order.closed` unchanged; a matching `order.replaced.previousOrderId` returns the existing cancelled view with the `:previous` suffix, preserving the envelope. Other events return `undefined`. `Store.readOrderClose` calls it from `scanBackward` and stops at the first defined result. Preserve legacy read behavior including parseable incomplete tails and skipping unparseable lines; no new scan or order sort.
- [x] **Integrate.** Leave the existing live check and metadata lookup in `Daemon.closingEvent`. In SSE, write the shared close view when it exists and otherwise the original event; keep stream lifecycle, `seen`, and terminal filtering unchanged.
- [x] **GREEN.** Root and Web typechecks; five-file targeted gate (35 passed); SSE/deadline/store follow-up gates; offline routing (67/67); full serial `npm test -- --maxWorkers=1` (266 files, 1,590 passed, 2 skipped).
- [x] **Review and record.** Independent implementation review found no integration blocker. Final targeted run: 53 passed across store, SSE, deadline, paging, recovery and authority. The roadmap and handoff record verification, boundaries and the next gate.

**Rulings after independent spec review:** The previous draft plan is superseded. Whole-row replay parity was invalid for live heartbeat and changing address evidence. A target transition cannot replace startup reconciliation; it needs separate proof. The path-bearing `EventLog` and any write or authority changes are omitted rather than introducing wrappers whose semantics cannot transfer. The exact read keeps JSONL's historical scan cost; the later candidate has to measure and replace it.
