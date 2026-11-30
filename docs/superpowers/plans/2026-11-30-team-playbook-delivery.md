# Team Playbook Delivery Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans and test-driven development.

**Goal:** Keep orientation text stable through presence changes and preserve role guidance on roster pushes.

**Architecture:** Remove presence from the shared renderer and rebuild the playbook using the matching entry in a roster update. Existing registration dedupe remains responsible for equal orientations.

**Tech Stack:** TypeScript, Vitest.

**Spec:** `docs/superpowers/specs/2026-11-30-team-playbook-delivery-design.md`

## Global Constraints

Keep explicit observer delivery and existing roster authority. Presence remains available in team status.

## Review Focus

A reconnect can refresh a presence snapshot without a change in membership. An existing observer can receive a roster refresh that removes a duty.

- [ ] Add regression cases in `tests/team-context-dedupe.test.ts` for presence-independent output and for observer guidance after a roster push. Run the cases against the old implementation.
- [ ] Update `renderTeamPlaybook` in `packages/protocol/src/index.ts` and `onRosterUpdate` in `packages/protocol/src/client.ts`. Preserve ordinary full-context delivery when instructions materially change.
- [ ] Run the team context, handover, observer and session regressions, then typecheck.
