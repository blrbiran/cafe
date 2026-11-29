# Team result closure — CLI/MCP delegate + report, task-status projection

Date: 2026-11-29
Issues: #199, #198, #197, #206, #219, #236, #208 (partial)
Status: approved in conversation; implemented (revised after independent review, see §Review)

## Intent

A real team journey (front door delegates, members work, front door reports) only
closes today when every host is a pi/omp session using the extension's
`cafe_ask(delegate: true)` and `cafe_reply(finalResult: true)`. A front door that
drives `cafe ask` from bash, or a human, has no equivalent: children are not linked,
reports cannot be written back, and the thread is stuck at `awaiting_report`. That
is the single biggest user-visible gap in the dogfooding ledger.

This change closes it for ordinary hosts without weakening the authenticated-agent
path.

## Goals

1. `cafe ask --delegate` creates a linked child Order as the human owner without
   hand-copying two ULIDs.
2. `cafe ask --parent` without `--parent-thread` stops being a silent no-op.
3. `cafe report` (human owner) and MCP `cafe_reply { reportThreadId, reportOrderId }`
   write a result back to a closed human Order. `cafe report --as <member>` is
   allowed with the local operator key.
4. `taskStatus` survives a follow-up after the child work finished (#219), and the
   projection reports `pendingChildren` instead of the Root substituting `0` (#236).
5. A TUI member with team identity keeps a durable resume proof, so a restarted
   terminal process can still report on its earlier Order (#208 TUI slice).

## Non-goals

- No automatic write-back of child completion into the parent (#194). The owner's
  standing design forbids an implicit final answer; this spec keeps that.
- No CLI impersonation of a Barista for creating linked work. CLI links as the
  human owner only; "act as Barista" stays an authenticated-peer/extension action.
- No change to routing, the wire `body`, or history.
- No new reserved feature flag.

## Constraints (do not silently undo)

- Provenance is recorded, not inferred (`origin`/`via` come from the caller).
- A linked child needs the parent recipient, or the human owner of the parent
  (`ownsHumanOrder`). This spec only routes the CLI down the existing human-owner
  branch.
- `order/report` already requires: the Order is the original human Order, the agent
  was delivered it, and the Order is closed. Keep those checks.
- Agent replies on authenticated assignment paths already require an owner-authored
  final acceptance. MCP report is a *human-owner* report, not an agent reply.

## Approaches considered

**A. Owner-key delegate + report (chosen).** The CLI already holds
`order-owner.key` and already sends it as `x-cafe-order-owner` (clarification
answers, cancel). The daemon already resolves that header into a human principal
and already allows `ownerLinkedParent`. So:
- `cafe ask --delegate` = CLI looks up the parent thread's current Order, fills
  `parentOrderId`+`parentThreadId`, and posts with the owner key. No daemon
  authorization change; it flows through the existing `ownerLinkedParent` branch.
- `cafe report` = a new human-owner HTTP route next to cancel/clarification that
  records an `order.reported` with `actor.kind=human` (or `operator` with `--as`).
Trade-off: the report is attributed to the owner, not the Barista. That is honest
and sufficient for "the human front door reports"; attributing a report to a Barista
from the CLI is the #199 identity gap, deferred.

**B. Give the CLI a Barista credential.** Let `cafe ask --as <member>` acquire a
per-member proof and link/report as that member. Closes more of #199, but needs a
new trust path (loopback + "member currently delivered this parent") and more
design. Deferred; the user chose to include `--as` only on `report` behind the
operator key, not on link creation.

**C. Docs only.** Point the playbook at `--parent/--parent-thread` and require the
model to copy IDs. Minimal, but reproduces the exact failure the tester logged
(orch gave up and used bash). Rejected.

## Design

> **Rev 2 (after independent review).** The review rejected the first §3: a human/operator
> `order.reported` with no `agentId`/assignment was silently dropped by `missingAssignmentEvidence`
> on any TLS/multi-Host network, and `--thread <parentThreadId>` would be a follow-up, not a child.
> Rev 2 adds `source` to `order.reported` and an operator/human branch in the evidence check, uses
> `--parent/--parent-thread` only, keeps `#219` from fabricating `done`, and makes a stale resume
> proof start a fresh identity instead of throwing.

### 1. `cafe ask --delegate` (CLI)

New flag. Requires `--to <address>` and `--thread <parentThreadId>` (or `--parent
<orderId> --parent-thread <threadId>`). Behavior:
- Resolve the parent thread's current `orderId` (from `/api/threads/:id`) unless
  `--parent` is given; set `parentThreadId` to the parent thread.
- Send `POST /api/orders` with `headers["x-cafe-order-owner"] = orderOwnerKey()`.
- Reject `--delegate` together with `--broadcast` or `--escalate` (mirror the
  extension's schema guard) and when no parent Thread can be resolved.

The daemon needs no change: `ownerLinkedParent` accepts it (verified:
`daemon.ts:3052`, `ownsHumanOrder` at `:5174`).

### 2. `--parent` without `--parent-thread` (#198)

Today this is provenance-only and silent. Options: make it an error, or warn.
Chosen: **warn on stderr and set a `warnings[]` entry in `--json`** stating the
Order is provenance-only and will not appear as a linked child. Keep it exit 0
(backward compatible) but never silent. When `--delegate` is present,
`--parent-thread` is auto-filled, so this warning never fires for delegate.

### 3. `cafe report` and MCP report (human owner)

New CLI command:
`cafe report <threadId> [orderId] <text...>`
- `orderId` defaults to the thread's current Order.
- Loopback only (like cancel). Sends `x-cafe-order-owner`; with `--as <member>`
  sends the operator key and attributes `actor.kind=operator`, `targetAgentId=<member>`.
- New HTTP route `POST /api/threads/:id/orders/:orderId/report`:
  - loopback or TLS;
  - human-owner branch: principal kind `human` and `ownsHumanOrder(order, ownerKey)`;
  - operator branch (`--as`): valid operator key, `member` must be a delivered
    target of that Order;
  - Order must be closed (reuse `closingEvent`);
  - records `order.reported` with the same dedupe as the RPC path
    (`findLastEvent` on identical text) and the same Root backfill behaviour.
- MCP: add `reportThreadId` + `reportOrderId` to `cafe_reply`'s schema; when both
  are present it calls the new HTTP route with the holder key instead of the
  operator reply path. (MCP already holds `mcpOwnerKey`.)

### 4. Projection fixes (#219, #236)

- `projectThreadTaskStatus`: when the latest turn has no linked child but earlier
  turns do, do not return `undefined`; fall back to the whole-thread aggregate so a
  follow-up after finished child work still reads `done`/`awaiting_report`
  consistently. Rule: if `latest` is empty and there is at least one non-clarification
  linked child anywhere in the thread, project from `parent.status` +
  `reportedOrderId` exactly as the `latest` branch does.
- `pendingChildren`: add a producer. In `projectTaskMeta`/`projectTaskMetas`, after
  computing `taskStatus`, set `pendingChildren` = count of linked children in
  `routing|delivering|working`. Thread it through `thread/task-statuses` instead of
  the Root's `?? 0`. A meta with no children gets `pendingChildren: 0`; a partial
  view keeps the field but sets `childrenPartial`.

### 5. TUI resume proof (#208 TUI slice)

When a pi/omp session registers with a team identity (`team` + `member`), create or
reuse a 0600 proof file at `CAFE_HOME/agent-identities/team-<team>-<member>.json`
(same shape as `managedAgentResumeStore`), and pass it to `CafeClient` as
`CAFE_AGENT_RESUME_FILE`. A plain (non-team) TUI keeps the per-process random
proof. This lets a restarted team TUI re-register with the same agentId and report
on its earlier Order. A non-team TUI restart still gets a new identity (unchanged).

## Open points settled as builder calls

- `--delegate` rejects `--broadcast`/`--escalate` (same guard the extension uses).
- `cafe report` requires the Order to be closed; on an open Order it says "reply to
  the open Order instead" (matches the RPC path).
- `pendingChildren` is omitted, not zeroed, when the child view is partial and the
  count is unknown; only a complete view writes an integer.
- MCP report is only enabled when the tool call carries both report IDs; otherwise
  it keeps the current operator-reply behaviour.

## Acceptance

- `tests/team-result-closure.test.ts` (new): CLI `--delegate` links a child as the
  human owner; `--parent` alone warns; `cafe report` closes `awaiting_report` →
  `done`; MCP `cafe_reply` with report IDs does the same.
- `tests/cross-turn-task-status.test.ts`: follow-up after finished child keeps a
  non-empty `taskStatus`; `pendingChildren` is a real count.
- `tests/team-sessions.test.ts`: a team TUI re-registers with the same agentId after
  a simulated restart and reports.
- Existing `tests/team-sessions.test.ts`, `tests/pi-extension.test.ts`,
  `tests/team-security.test.ts` stay green.
## Review outcome (rev 2)

An independent reviewer, reading the code, rejected the original §3 with three blocking findings,
all fixed:

1. A human/operator `order.reported` would be dropped by `missingAssignmentEvidence`
   (`daemon.ts` ~4916 requires an agent actor). Fixed by adding `source: "agent" | "operator"` to the
   event and an early operator/human branch that needs no assignment. Agent reports are unchanged.
2. `cafe ask --delegate` must not use `--thread` (that is a follow-up in the same Thread). Fixed: it
   uses `--parent/--parent-thread`, deriving the order id from the parent Thread.
3. The `#219` fallback must not fabricate `done`. Fixed: it returns a status only for the latest turn
   or when `reportedOrderId` matches; a partial view never yields `done`.

Also applied: `pendingChildren` is an integer only on a complete view and excludes unanswered
clarifications; MCP reuses the CLI's `order-owner.key`; a stale TUI resume proof starts a fresh
identity (via `client.connect`) instead of throwing.

Deferred (documented, not done this round): `--as <member>` reports share the `order.reported`
shape and so are not visually distinct from an agent report in every surface; the small window
between an agent-created child closing on another Host and `reportedOrderId` syncing remains
`awaiting_report`; the CLI/MCP `report` runs on the Order-owning Host only.
