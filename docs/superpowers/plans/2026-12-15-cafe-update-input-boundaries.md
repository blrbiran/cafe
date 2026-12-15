# Update Input Boundaries Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refuse invalid inputs before update, Order, wait, channel-query, or HTTP administration side effects.

**Architecture:** Pure value bounds in the protocol module, CLI text parsing at Commander, server JSON and option validation at the HTTP boundary. This plan does not change live updater/shutdown protocol or make old daemons automatically resume admission.

**Tech Stack:** TypeScript, Commander, Node HTTP, Vitest.

**Spec:** [Bounded update drain](../specs/2026-12-15-cafe-bounded-update-drain-design.md#independent-review-disposition).

## Global Constraints

Zero is meaningful for ask timeout, report grace and drain; wait-only timeout is positive. Duration integers after seconds conversion must fit Node; reserve 5,000 ms for drain transport. Preserve the legacy finite fractional HTTP drain value by rounding up to the integer clock. Channel before/after are safe integer milliseconds; zero preserves the legacy no-bound sentinel. Empty CLI strings never mean zero. Preserve true zero-byte HTTP defaults and 413. Do not add a new cancel action to `wait`.

## Review Focus

Blank input; sub-millisecond and overflowing durations; input rejection before body/resource acquisition; empty HTTP versus errors; wait timeout before any Order has been observed.

### Task 1: Command and programmatic budgets

- [ ] In a real CLI subprocess with the isolated test environment, assert invalid `ask --timeout` (NaN, negative, overflow, blank), `wait --report-wait` and `update apply --timeout` fail with a named option error, not a connection or file error. Add channel timestamp and explicit daemon drain argument checks; assert the parser preserves literal zero where documented.
- [ ] Red: run the CLI argument file. Expect old numeric coercion to miss at least one validation.
- [ ] Add a focused `packages/cli/src/numeric-options.ts` with `secondsOption(name, allowZero, maxMs)` and integer parser `integerOption(name, min, max)`. Register parser callbacks where the flags are defined, keep CLI duration values in milliseconds internally and adapt defaults. Validate `ApplyOptions` before locking or staging; share the drain maximum with HTTP. Channel query validation uses the same bounds at both ingresses.
- [ ] Run CLI help, update, channel and timeout related tests; refresh the normalized command-tree fixture only for documented option changes.

### Task 2: HTTP values fail before side effects

- [ ] Assert malformed JSON is a stable `bad_request` through an isolated route/test; cover content-length and streamed oversize as existing fixtures allow. Test the decoder and rejection of wrong-shaped drain request values without a real job or daemon maintenance operation.
- [ ] Red: run the focused parser/HTTP test; confirm the old unclassified error or invalid-body acceptance.
- [ ] Catch `SyntaxError` only around `JSON.parse` in `packages/daemon/src/api/http.ts`. Remove the blanket read catches in `server.ts`; at drain accept an object with omitted `timeoutMs` or integer milliseconds within the shared range. Reuse positive safe timestamp validation at channel listing, not a forgiving fallback.
- [ ] Rerun HTTP limits, structured Order validation, channel, API routes and team admin tests.

### Task 3: Wait-only budget

- [ ] Assert CLI `wait --wait-timeout` registers and is validated before IO. Test follower with stalled preselection and a known delegated run; no cancel, and no guessed status when unobserved.
- [ ] Wire the existing non-cancelling timer in `orders.ts`; pass an explicit wait-only mode to `follow.ts` if needed to preserve ask's older output and use `unknown` before observation. Keep interrupted/unfinished `wait` nonzero and document both Chinese and English behavior. Update the command tree fixture.
- [ ] Run CLI/follower tests, then review and commit only after the targeted checks pass. Live-upgrade lease/receipt protocol is a separate implementation plan after its proof gates.
