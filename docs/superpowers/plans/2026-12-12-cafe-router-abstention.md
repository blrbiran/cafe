# Router Abstention Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** An explicit model abstention delivers to nobody; malformed model output is visibly delegated to the existing rules policy.

**Architecture:** Parse and validate the model object in `router.ts`. Represent a negative decision with compatible `RoutingDecision` fields plus optional `noOwner: true`. Maintain the marker through channel classification and the stored route; existing settlement still closes a zero-target Order as failed.

**Tech Stack:** TypeScript, Zod transport types, Vitest, offline rules evaluation.

**Spec:** [Explicit automatic-router abstention](../../specs/cafe-router-abstention.md), including mixed-version display limitations and durable outcome boundary.

## Global constraints

No protocol/schema bump, no explicit-route policy changes, no paid model calls. Keep existing rules fallback and cache policy. Invalid model fragments do not enter diagnostics. Short or invalid variant partitions fall back to the shared message for all targets.

## Review focus

Abstention versus historical empty targets; unknown/invalid or duplicate IDs; partially invalid partition; old-peer decoding and old Edge failure classification; explicit broadcast bypass and zero assignment evidence.

- [x] In `tests/router-control.test.ts`, add fake cases for valid `abstain`, empty with `unicast`, unknown and mixed targets, two distinct unicast targets, malformed prose-wrapped/array JSON, unknown mode, and invalid partitions. Keep de-duplication and broadcast assertions. In `tests/per-target-questions.test.ts` drive genuine delivery with fake `LlmRouter`, verifying exact per-target text, shared-body fallback, no dispatch/assignment for abstention, and failed closure. Run both suites before code; failures should show fallback/incorrect targets or invalid variants accepted.
- [x] Modify `packages/daemon/src/router.ts`: require a JSON object, optionally remove one complete JSON fence, validate mode and target set, and emit canonical negative result without invoking rules. Normalize target ordering, adjust reasons for downgrade, and keep only unique non-overlapping ranges of the original source when partition is complete. Use fixed shape diagnostics; leave transport/model-call failures on the existing path.
- [x] Modify `packages/protocol/src/index.ts`, `packages/daemon/src/orders/routing.ts`, and the ordinary zero-target path in `packages/daemon/src/daemon.ts`: additive optional `noOwner: true`, no replacement by an availability failure, and show the existing fixed route reason. Preserve older readers' ability to decode the record. Extend `tests/routing-fixtures.ts` with clear scoped and uncertain rules controls.
- [x] Run `vitest run --maxWorkers=2 tests/router-control.test.ts tests/per-target-questions.test.ts tests/routing-hints.test.ts tests/channel-routing.test.ts`; `npm run routing:eval`, `npm run typecheck`; review behavior and show the diff before commit.
