# CLI Ask Body File Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Submit Markdown from a path or stdin intact and verify the exact submitted body.

**Architecture:** Separate bounded source selection from the existing HTTP call. Keep receipt data scoped to this CLI invocation; reuse the wait output and error formatter. Share the existing HTTP JSON limit without changing its value.

**Tech Stack:** Node 22.19+, TypeScript, Commander, Vitest, existing Cafe CLI/support fixtures.

**Spec:** `docs/superpowers/specs/2026-12-14-cafe-ask-body-file-design.md`

## Global Constraints

No wire, API, persisted schema or MCP behavior changes. Cap JSON at 1 MiB. Mixed source exit 2, missing source exit 1, one JSON object. Do not normalize or silently decode invalid UTF-8. No Order on input errors.

## Review Focus

Named FIFO with no writer must not hang. Stdin beyond the cap while its writer stays open must exit. JSON escape expansion must not bypass the cap. Waiting or post-acceptance failure must retain the issued double ID. Standalone wait must not invent a receipt. Each boundary is covered in the task below.

### Task 1: Bounded CLI input and one exact receipt

**Files:** `packages/cli/src/ask-body.ts`, `packages/cli/src/groups/orders.ts`, `packages/cli/src/context.ts`, `packages/cli/src/follow.ts`, `packages/cli/src/errors.ts`, `packages/cli/src/main.ts`, `packages/daemon/src/api/http.ts`, a dependency-safe shared limits export, `tests/cli-ask-body.test.ts`, `tests/fixtures/cli-command-tree.txt`.

**Interfaces:** `readAskBodyFile(source: string): Promise<string>`, `AskReceipt = { threadId: string; orderId: string; bodyBytes: number; bodySha256: string }`. `FollowOptions` receives optional `receipt` and a no-inline-input hint; plain wait never sets them. A submission error preserves the original error as `cause` and carries the optional exact receipt in the CLI-only error handler.

- [x] Add CLI subprocess tests: BOM, CJK, literal shell punctuation, CRLF and final newline from a file survive exact `order.created` lookup; fixture independently hashes source bytes. Stdin waits for a real final reply and returns both IDs and matching digest. `--wait-timeout` receives its own receipt. A closed Order read with `wait --json` has no digest. Non-delivery after a persisted Order retains the creation receipt and exits 1.
- [x] Add no-daemon tests that assert parsed `missingArgument` exit 1, conflicting sources exit 2 even with an empty argument token, empty/missing/nonregular/invalid bytes, JSON escape overflow, and oversized stdin whose writer stays open. Ensure none submits or initializes a Home. Use a native FIFO fixture only on POSIX.
- [x] Run `CAFE_TEST_RERUN=0 npm test -- --maxWorkers=2 tests/cli-ask-body.test.ts`. Confirm failures come from absent `--body-file` or absent receipt, not fixture setup.
- [x] Implement the file source using nonblocking descriptor open, regular-file check, capped reads including one extra byte, strict UTF-8 with preserved BOM. Source preflight uses existing CLI structured errors; exact serialized request is checked against the HTTP limit before POST. Update command usage/help and snapshot.
- [x] Feed the same body to POST and the receipt hash. Emit upload/routing and wait results through existing paths. An accepted POST with an exact receipt retains it for later errors, including zero targets; never claim a receipt on failed POST. Consume stdin only explicitly and do not attach an inline prompt afterward.
- [x] Verify targeted CLI/follow/HTTP tests and `npm run typecheck`; compare only expected snapshot hunks. Request independent diff review, then stage only this slice and commit after showing diff. Run the complete integration suite before main.
