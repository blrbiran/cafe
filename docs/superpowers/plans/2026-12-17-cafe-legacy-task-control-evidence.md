# Legacy Task Control Evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make legacy cancellation actionable without overstating what stopped, and prevent a local cached parent from authorizing a link after retention removed its exact creation.

**Architecture:** Bound diagnostic reads by the existing exact children index and committed creation facts. Preserve legacy decisions and cancellation effects; expose evidence only to controllers of the exact requested turns. Reuse the Store's exact evidence lookup in the substantive local parent guard.

**Tech Stack:** TypeScript, Node SQLite, Cafe daemon, CLI, Vitest.

**Spec:** [Team task handoff and stop](../specs/2026-12-17-cafe-team-task-control-design.md), delivery step 1 and independent review decisions. Steps 2–4 need separate plans and activation gates; this plan implements no task handoff, durable stop, default inbox or native installer change.

**Execution record:** Both tasks implemented with RED/GREEN tests. Final review also required a partial-observation warning with no observed runs, preserving a successful JSON receipt through unknown optional details, and rendering legacy Host names. All three have regressions. See Round 146 in [handoff](../../handoff/handoff.md) for verification and open activation work.

## Global Constraints

No schema, protocol version, default capability, automation of operator commands, or change to existing exact cancellation authority. Ordinary asks add no I/O. Use isolated tests and an independently reviewed final diff. Keep public output free of raw credentials and avoid formatting unvalidated input as a command.

## Review Focus

Wrong credential on a different historical turn; old middle Order with a newer turn on its conversation; more matching activity than fits a page; success with cascade or partial data under `--json`; retained credentials and hot snapshots after the creation went away.

### Task 1: Stop using pruned local authority (#401)

**Files:** `packages/daemon/src/daemon.ts`, `tests/thread-delete.test.ts`.

- [x] Add a real retention regression: close and warm a local human-owned parent; prune its only historical Thread; same-owner linked create is `unknown_parent` and inserts no child. Verify an ordinary ask with only a provenance ID (no parent Thread) still works. Preserve retained historical parents. At the existing gated replacement-after-routing test, add the retention variant and confirm the earlier child remains open with no child replacement.
- [x] Run `node_modules/.bin/vitest run --maxWorkers=2 tests/thread-delete.test.ts`. The new retention cases must fail at the observed admission outcome, not at fixture setup.
- [x] In `assertLinkedParentAvailable` enforce exact retained creation for a parent attributed to this Home; check owner and embedded pair (reused Store validation), retaining the existing manual tombstone and remote behavior. The synchronous checks also cover escalation and inherited linked follow-up; replacement repeats the same guard after its last await before staged writes. Keep provenance-only unchanged.
- [x] Run the test above plus `tests/clarification-direct.test.ts` and `tests/delegated-lineage-evidence.test.ts`; verify no new ordinary-write path or unauthorized cross-Home authority.
- [x] Review and commit the validated slice.

### Task 2: Give actionable advice for legacy cancellation (#399)

**Files:** `packages/daemon/src/order-dependencies.ts`, `packages/daemon/src/{daemon,server}.ts`, `packages/protocol/src/index.ts`, `packages/cli/src/{context,errors,main}.ts`, `packages/cli/src/groups/core.ts`, `tests/cancel-cascade.test.ts`, `tests/cli.test.ts`.

**Interface:** One optional `linkedWork` observation on successful cancellation and stale cancellation; `active` lists exact `{ threadId, orderId, host }` entries with requesting/accepting roles unchanged, `limited` marks bound or unverifiable evidence. All entries are observations from this Home, not a global census. Existing success parameters and error code remain unchanged. Only format executable CLI commands for strict plain Cafe IDs; run on the identified Home with `--operator`. The error remains nonzero and its JSON has `linkedWork`; success stays zero and has exactly one JSON document, even with `cascaded` and legacy details. A nonempty result is not execution permission.

- [x] Add daemon tests for closed parent with a live grandchild of a historical intermediate, specific stale request, invalid key and mismatched pair, no cancellation events from advice, and successful current cancellation with residual older work. The older turn of another credential and the newer turn on an unrelated branch must not be disclosed. Check bounded truncation and a verified mirrored child where practical; report only `active` evidence when it is known.
- [x] Add CLI subprocess assertions for text commands and pure JSON on both success and stale. Run targeted tests and witness the new assertions fail before changing product code.
- [x] Build bounded exact-path diagnostic observation (256 lookups/rows maximum, up to 12 distinct active entries, all walks bounded and paged). Start from authorized, locally retained root(s). For stale, only the exact requested pair. After successful current cancel, only authorized prior roots of the same Thread; use the former cancellation secret or verified local operator for each root. Verify each direct ancestry edge from committed creation, including closed intermediate turns, without consulting mutable routing or copying raw shell commands from the daemon. A legacy view cannot certify absence on unseen Hosts; a failure to build advice must not replace the already applied cancellation result.
- [x] Carry `linkedWork` on the corresponding HTTP error and success and through CLI. Render operator instructions only for evidence returned; use a single renderer for success and error advice, and leave JSON unadorned. Structured diagnostics do not change the Web task UI.
- [x] Run `node_modules/.bin/vitest run --maxWorkers=2 tests/cancel-cascade.test.ts tests/cli.test.ts tests/clarification-direct.test.ts` and `npm run typecheck`. Independently review authority, evidence bounds and legacy behavior; commit the verified slice.
