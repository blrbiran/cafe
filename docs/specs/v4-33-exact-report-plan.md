# Exact Late Reports Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans or superpowers:subagent-driven-development; verify red before green.

**Goal:** Send every explicit late report to its original Order, even if a delegation wake is also present.

**Architecture:** In the extension, the complete ID pair wins before the legacy delegation lookup when there is no active Order. The daemon's existing protected-delivery check still decides whether it accepts the report. A partial explicit Order ID is refused.

**Tech Stack:** TypeScript, Pi/OMP extension, Vitest and the isolated Cafe daemon.

**Spec:** [v4-33](v4-33-deferred-results.md), first increment. The independent review of the larger spec found that runtime completion adapters and the owner-side pending transition need separate design.

## Global constraints

Preserve ordinary final replies, legacy delegation reports and existing open/cancelled validation. Do not add an inferred pending state or automatically route a third-party completion by recency. No paid model runs.

## Task: Keep exact report selectors exact

**Files:** `packages/pi-extension/src/cafe.ts`, `tests/pi-extension.test.ts`.

- [ ] Extend the delegation continuation fixture with a complete pair naming the worker's child Order, not the caller's parent. The reporter was not a recipient: expect refusal and no parent report. With only `reportOrderId`, expect both-ID validation and no report. The existing bare-final call still reports to the parent.
- [x] Add a separate late-report fixture: while C is active submit B's and A's results using their explicit pairs without `finalResult`, repeat A's identical payload, and then finish C. Try empty report fields and assert refusal with no interim reply. Assert one report for each original Order and precisely C's normal answer in C.
- [x] Run the fixtures before adjusting `cafe_reply`. The child report wrongly reaches the parent and the empty selector produces an interim reply on C.
- [x] Resolve a complete pair directly and reject a lone order ID before consulting the delegation, in the branch that already handles closed Orders. Preserve the active `finalResult` branch; detect normal report mode by presence, including an empty field.
- [ ] Verify both fixtures, typecheck and review the diff. Commit after verification.
