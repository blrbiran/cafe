# Cafe collect intent implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task by task. Steps use checkboxes for tracking.

**Goal** Preserve explicit `any`, explicit `all` and omission when CLI and standalone MCP create an Order.

**Architecture** Keep the protocol-7 `collect` field and current owner settlement. Change only the two caller encoders. Verify the request through actual committed creation events and check settlement and keyed retries against an isolated daemon.

**Tech stack** Commander, standalone MCP, HTTP Order creation, Vitest.

**Spec** [Multicast collection design, release sequence step 1](../specs/2026-12-12-cafe-multicast-collection-design.md).

## Constraints

- Keep the CLI help text and displayed default, protocol version, daemon behavior and idempotency hashing.
- Neither caller adds `idempotencyKey`. API callers already using a key must retry with the original `collect` field presence and value.
- This slice ends at ingress. Receipt-aware behavior remains gated on owner admission and replay. Automatic split collection and remote rollout have their own acceptance gates.

## Tasks

### CLI encoding and settlement

- [x] Add a regression in `tests/routing-grace.test.ts` that runs `cafe ask --async` against an isolated two-target daemon for omitted collect, explicit `any` and explicit `all`. Check the exact `order.created` field for each request. Hold the second acknowledged Agent until after the first answer. For omission and `any`, verify the existing `skipped: another Barista answered first` disposition and exact close while that Agent is still held. For `all`, release the second answer after the first is recorded and verify both finals precede close.
- [x] Run the focused test and confirm explicit `any` loses its field before the change.
- [x] In `packages/cli/src/groups/orders.ts`, use the action's Commander command argument and `getOptionValueSource("collect")` to forward the supplied value only when it came from the CLI. Keep the option registration intact.
- [x] Run `npm test -- tests/routing-grace.test.ts` and compare the `--collect` help line with the existing fixture.

### Standalone MCP encoding and API retry compatibility

- [x] Add a `cafe_ask` regression to `tests/mcp.test.ts` that checks omitted, explicit `any` and explicit `all` on the corresponding committed `order.created` records.
- [x] In `tests/caller-identity.test.ts`, post omitted collect and explicit `any` under separate keys. An identical retry returns the original result. Switching field presence under a live key returns HTTP 409 with `idempotency_conflict` in both directions. The omitted request models the old CLI encoding.
- [x] Run the focused cases and confirm MCP loses explicit `any` before the change. Keyed API checks should pass before and after.
- [x] In `packages/cli/src/mcp.ts`, forward both advertised enum values and keep omission absent.
- [x] Run `npm test -- tests/routing-grace.test.ts tests/mcp.test.ts tests/caller-identity.test.ts` and `npm run typecheck`. Record the results and the acceptance still pending for the behavior releases.

Round 116: focused routing grace, MCP, caller identity and CLI help tests passed (25 tests in 4 files); typecheck passed. Protocol 7's grace remains unchanged. Start the next behavior slice with the reviewed spec's pinned owner cutoff, replay, terminal admission and versioned rollout gates.
