# Routing and Result Admission Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans for the sequential changes and independent review for the integrated branch.

**Goal:** Improve routing evidence and let a protected recipient explicitly mark a result pending.

**Architecture:** Routing decisions, owner settlement and derived result views keep separate responsibilities. Reuse assignment and journal facts, the existing committed reply reference and the authenticated report path.

**Tech stack:** TypeScript, SQLite, Vitest, local daemon and Pi/OMP adapter.

**Spec:** `docs/superpowers/specs/2026-12-13-cafe-routing-admission-design.md`

## Steps

- [ ] **A1:** In `router.ts`, preserve bounded fallback for unfamiliar tasks, gate private parts with the shared clause checks, and rank equals by availability followed by existing history and idle preferences. In `orders/routing.ts` and CLI `groups/orders.ts`, describe reachable options without choosing a different team. Use routing rules, router control and channel tests. Run `npm run routing:eval -- --min-accuracy 1 --repeat 2 --max-unstable 0` with exact recipients and body expectations.
- [ ] **A2:** In `RoutingDecision` and `thread-state.ts`, project optional downgrade reason without adding a new enum value to an existing closed failure field. Clear the projection on next-turn creation. Verify model broadcast, capped fan-out, and rejected partition. Expose structured routing evidence in JSON and bounded recent-Thread statistics.
- [ ] **A3:** Keep one reducer target phase as the receipt evidence. Run the existing negotiated-versus-legacy grace and schema fence suites. Keep the production feature flag closed. Remove test or helper duplication where coverage already exists.
- [ ] **A4:** In `client.ts` and the daemon's Agent RPC, bind `order/defer` to the exact protected assignment and owner. Unit-test or integrate late and conflicting retries first. Share normal append and close mechanics, preserve the marker through TLS hydration and project it into exact and latest-turn views. Use the existing report RPC to end pending. In `cafe.ts`, route the explicit flag to the distinct method and skip the automatic human report. Exercise the normal Pi tool path, persisted state, follow-up and report.
- [ ] **Release:** Review #392 busy/idle behavior without code changes. Review the integrated branch independently. Run typecheck, offline routing eval, Web check/build, then the full isolated suite. Update the handoff with coverage and outstanding gates. Fast-forward main after verification and push once to origin.
