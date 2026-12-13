# Unified Order evidence: exact reads, work state, waiting bound (#393 / #293 / #350)

Status: rev.4 after independent review and implementation checks. Scope: the structural slice of #393, the projection slice of #293, and the consumer-side fact fallback of #350. Protocol 7, schema 12. No wire request shape, feature advertisement, storage schema or settlement policy changes. #392 (Notice into a busy Thread), #332 (collection publication gates), #335 (stable directory identity), #344 (worker extension surface) and #376 (legacy replay) are separate.

Companion records: [v4-25 waiting-for-input](../../specs/v4-25-waiting-for-input.md) (the existing waiting-state semantics; its §4 "deadlines are unchanged" is the boundary this revision narrows), [order waits and observer close-out](2026-12-13-cafe-order-waits-and-observer-close-design.md) (the `Last reported:` CLI line shipped in Round 124).

## Sources and responsibilities

The journal provides exact Order evidence. The registry provides the session's latest reported status. A consumer joins them using both IDs. Linked children expose recorded outcomes. The outcome of a child Order does not establish the meaning of its text or certify approval. Runtime failure classification remains in #347.

## Existing sources of truth (kept)

- `OrderCore` owns assignment and close. `projectTaskStatus` / `projectThreadTaskStatus` derive task completion. `projectOrderResult` reads one exact Order's events.
- `ThreadMeta` is the durable projection. `AgentRecord.status` / `activeOrders` / `waitingFor` is live evidence reported by the runtime, never journaled. An Edge can load a cached registry with earlier waiting observations. The owner uses a current local session and its exact active assignment for deadline decisions.
- `observer/read` authorizes against the loopback request plus the Host's authoritative roster; identity fields are client-supplied.
- `order.heartbeat` is live-only: it refreshes `lastProgressAt` in the live fold, but is never stored, so a replay never treats it as progress.
- Existing evidence: the CLI exact read already prints a `Last reported:` wait line when the registry has both exact IDs; the observer digest already carries a waiting member. This slice unifies those paths; it does not claim they are absent.

## E1. Exact read error classification (#393)

Problem: an observer that passes a Thread ID as `orderId` receives `not_found: no Thread you can read here`, which reads as "no permission or no such Thread". It then concludes from `replies.length` that the member did not write back, although `order.reported` exists.

Rules, in order:

1. Authorization is unchanged and first. A caller failing the loopback + authoritative-roster check keeps the single hidden `not_found`; an unreadable Thread and an unknown Thread stay indistinguishable.
2. After authorization, `orderId` absent reads `meta.orderId` (the current turn), as today.
3. After authorization, an explicit ID missing from the readable Thread returns `order_not_in_thread` with the current Order ID and guidance to omit `orderId` when the current turn is intended. A foreign ID and a missing ID produce the same scoped result. The explicit Thread-ID mistake gets a corrective message. An exact request never switches turns.
4. The asker-only `order/result` keeps its existing access checks and `not_found` behavior. HTTP already permits Thread reads after loopback/token authorization. A wrong ID for an existing Thread returns HTTP 400 with `latestOrderId`. An unknown Thread or unavailable result for a known Order still returns 404.
5. The versioned guides explain how to read the original Order and distinguish replies from result reports. A failed lookup is an evidence gap.

## E2. One work-state projection (#293)

Problem: the CLI wait line, the Web agent card, `cafe agents`, the digest and the router each decide "idle / working / waiting" separately. A stale registry record and a closed Thread can show contradictory states.

New pure module `packages/protocol/src/work-state.ts`, exported as `@cafe/protocol/work-state` like the existing split modules (`order-wait`, `status`, `views`). It imports protocol types only (no zod needed), and a bounds test asserts it has no `daemon`/`store`/node-builtin import (the existing `architecture-boundaries` test scans only daemon `domain`/`store`/`services`, so this is a new, small rule for the protocol module).

```ts
export type WorkState =
  | { kind: "idle" }
  | { kind: "working"; threadId?: string; orderId?: string; unboundPrompt?: WaitingFor }
  | { kind: "waiting-input"; waiting: WaitingFor; threadId: string; orderId: string }
  | { kind: "stale"; claim: "working" | "waiting-input" };

export function projectWorkState(
  agent: Pick<AgentRecord, "status" | "activeOrders" | "activeThreadId" | "activeOrderId" | "waitingFor">,
  thread?: { threadId: string; orderId: string; open: boolean },
): WorkState;
```

Interpretation rules:

- `activeOrders` is authoritative when present, including `[]` (empty means none). A record without it falls back to `activeThreadId`/`activeOrderId`.
- `waiting-input` requires `status === "busy"`, a `waitingFor`, and both `waitingFor.threadId` and `waitingFor.orderId` non-empty.
- A dialog with no Thread/Order binding is `working` with `unboundPrompt` set. It is never attributed to an Order; the router still sees the session-level signal through `unboundPrompt` and keeps today's "unavailable" ordering.
- With a `thread` argument, a waiting state applies only when its binding matches that Thread/Order and `open` is true. An exact wait requires both matching IDs and an active assignment. Another Order’s dialog does not apply. A matching busy or waiting assignment on a closed Order is stale. `stale` carries only the claim, never Thread/Order IDs, so a stale record cannot point a consumer at a closed Order.
- Without a `thread` argument (`cafe agents`, team roster, digest), a bound dialog is `waiting-input` exactly as today; the projection only adds the unbound/stale distinctions.
- `waitingFor.title` stays untrusted model text and is quoted only where consumers already quote it (`waitingText`).

Consumers switch with identical strings on paths that already agree: `cafe agents`, `cafe team status`, the `cafe thread` / `--order` wait line (its existing exact-ID guard becomes the `thread` argument), the Web agent card and conversation header, the observer digest, and `availabilityLabel` in the router. Session-wide views retain the terminal prompt even without a current assignment. After cancellation, the Web can still show a terminal action for the exact cancelled Order using the session report.

## E3. Bound a terminal wait (#293)

For default unicast Orders, a heartbeat from the acknowledged target renews its lease while a current local session reports an exact terminal wait. The heartbeat leaves the existing idle deadline in place. At idle expiry, a still-waiting target receives the recorded failure reason `waiting for input in its terminal`. The existing result of reaching the Order deadline is terminal. It does not dispatch a fallback. Explicit deadlines, the hard cap, fan-out and negotiated collection preserve their current handling.

The live reducer can consult the current session. Journal fold and recovery run without that callback. The timer uses the Order’s existing clock, and no client timestamp sets a deadline. Remote registry copies are display evidence. Cancel receipts keep the distinction between an Order close and an observed terminal recovery. A third-party terminal dialog may still need local action.

## E4. Consumer fact fallback for linked work (#350)

Use the exact result’s existing local child read once. `children` is a bounded preview of up to 50 local observations with both child IDs, status and recorded outcome. Failed or silent children are listed first. A report for the exact failed Order takes precedence over the absence of a reply, and the failure status remains visible. Cancelled children retain their cancellation. An explicit pending result and an open child get distinct outcomes. A bounded or filtered set is marked partial. Cross-Host coverage follows the existing child listing, which can contain evidence absent from the exact local view.

The observer sees child IDs only for eligible channels. The asker-only RPC shows children in the parent’s channel. HTTP retains the authority of the existing child listing. Mirrors outside the RPC scope are omitted. CLI (including JSON), MCP and Pi/OMP retain failed or silent linked work using the returned evidence. Web uses the same classifier on its existing child view. `taskStatus` and settlement remain unchanged. A successful child reply is evidence of a reply. Required review still needs the exact reviewer conclusion and its provenance.

## E5. Playbook text (minimal)

- Observer: distinguish "could not read it" from "did not report"; cite the exact Order; use `reports`/`finalReport` as write-back evidence.
- Front door: when a linked child failed or closed silently, say which one and that the result is incomplete.
- Keep the existing silent-recording and combined-urgent rules. No new question, Notice or queue semantics.

## Acceptance

1. Check observer exact and current reads across two turns, wrong and foreign Order IDs, and a Thread on an unauthorized channel. Keep one exact event read. Confirm HTTP corrects a mismatched ID and preserves 404 for a missing Thread.
2. Verify that an explicit empty assignment array takes precedence over legacy IDs, and that a closed/replaced turn cannot appear as an active wait. Keep session-level waiting visible for queued work and independent dialogs.
3. Keep a local acknowledged target waiting and heartbeating beyond a shortened existing idle window. Verify the exact failure closes the Order while explicit deadline, hard cap and ordinary heartbeat tests pass. Preserve cancellation and recovery tests.
4. Verify child IDs, report-only outcome, rejection of foreign-channel children in observer reads, and a failed child beyond the normal preview size. Keep task status independent of the preview. Test negative review transport with scripted peers. Record real-model adherence as a separate acceptance check.
5. Run typecheck, the full suite, strict routing evaluation, Web check/build and the package smoke.

## Non-goals

- No protocol version bump, new feature advertisement, schema change or new journaled event type.
- No silent Order substitution in any reader.
- No forced unfreeze of a TUI dialog; cafe does not press keys.
- No new Notice path, observer wake, or required-review protocol field (#350's remaining release evidence and #392 stay separate).
- No change to `#332` publication gates or the `local-collection-v1` advertisement.
