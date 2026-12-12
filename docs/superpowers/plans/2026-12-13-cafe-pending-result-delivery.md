# Pending result delivery implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Make explicit deferred results truthful in CLI views and safe to submit or retry.

**Architecture:** Reuse indexed exact Order facts, the existing report writers and the current Thread projection. The Pi/OMP adapter selects the explicit report before considering active replies.

**Tech Stack:** TypeScript, Node SQLite and Vitest.

**Spec:** [Pending result delivery](../specs/2026-12-13-cafe-pending-result-delivery-design.md).

## Global constraints

- Existing same-Host, protected, single-recipient deferral. No schema, protocol or settlement change.
- Keep ordinary and delegated reports on non-deferred Orders working as before.

## Review focus

- TLS reference hydration and exact reads after restart and follow-up.
- Owner and recipient compete for one result, regardless of attribution.
- A replay after a lost acknowledgment may follow a newer Order.
- Closed interim must fail even while the extension still has an active run.
- Mixed report and interim selectors must not target the active Order.

### Task 1. Pin submission and result views

- [ ] Extend `tests/order-result-pending.test.ts` for duplicate versus conflict, closed interim, both writer orders, and exact/default CLI reads. Add a case in `tests/pi-extension-late-report.test.ts` for the exact pair with `finalResult: true` while a different Order is seen. Run both files and observe the regressions.
- [ ] Add the shared first-final read in `store.ts` and first-report read in `order-facts.ts`. In `daemon.ts` apply the same synchronous deferred-result duplicate check at both writers, and refuse discarded interim text. Validate operator report credentials in `server.ts`.
- [ ] Dispatch an exact report pair first in `pi-extension/src/cafe.ts`. In `cli/src/groups/core.ts` preserve the pending marker and render the same actionable note for a current or exact pending result. Keep history and raw JSON unchanged except for the optional exact marker.
- [ ] Run the focused regressions, typecheck and independent review. Commit the verified slice.
