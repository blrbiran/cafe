# Unified Order evidence: exact reads, work state, waiting bound (#393 / #293 / #350)

Status: rev.3 after independent review. Scope: the structural slice of #393, the projection slice of #293, and the consumer-side fact fallback of #350. Protocol 7, schema 12. No wire request shape, feature advertisement, storage schema or settlement policy changes. #392 (Notice into a busy Thread), #332 (collection publication gates), #335 (stable directory identity), #344 (worker extension surface) and #376 (legacy replay) are separate.

Companion records: [v4-25 waiting-for-input](v4-25-waiting-for-input.md) (the existing waiting-state semantics; its §4 "deadlines are unchanged" is the boundary this revision narrows), [order waits and observer close-out](../../superpowers/specs/2026-12-13-cafe-order-waits-and-observer-close-design.md) (the `Last reported:` CLI line shipped in Round 124).

## Why one slice

The external ledger records one failure as four symptoms: an observer reads the wrong Order, a member waits at a terminal but views disagree about what that means, a front door cannot tell which linked child failed, and a crash shows only "no answer produced". Each symptom was patched in its own formatter, producing several independent projections of the same facts (`ThreadMeta.targetStates`, the live `AgentRecord`, `finalReport`, `dialogCancellations`, the playbook) that silently disagree.

This slice adds one interpretation layer. It adds no second source of truth: the journal stays the record, the live registry stays live evidence, and each consumer asks the same pure function what the two mean together. All response changes are additive; no new event type.

## Existing sources of truth (kept)

- `OrderCore` owns assignment and close. `projectTaskStatus` / `projectThreadTaskStatus` derive task completion. `projectOrderResult` reads one exact Order's events.
- `ThreadMeta` is the durable projection. `AgentRecord.status` / `activeOrders` / `waitingFor` is live evidence reported by the runtime, never journaled. The Root's registry cache (`registry` table) restores these records across a restart, including a `waitingFor` reported before it.
- `observer/read` authorizes against the loopback request plus the Host's authoritative roster; identity fields are client-supplied.
- `order.heartbeat` is live-only: it refreshes `lastProgressAt` in the live fold, but is never stored, so a replay never treats it as progress.
- Existing evidence: the CLI exact read already prints a `Last reported:` wait line when the registry has both exact IDs; the observer digest already carries a waiting member. This slice unifies those paths; it does not claim they are absent.

## E1. Exact read error classification (#393)

Problem: an observer that passes a Thread ID as `orderId` receives `not_found: no Thread you can read here`, which reads as "no permission or no such Thread". It then concludes from `replies.length` that the member did not write back, although `order.reported` exists.

Rules, in order:

1. Authorization is unchanged and first. A caller failing the loopback + authoritative-roster check keeps the single hidden `not_found`; an unreadable Thread and an unknown Thread stay indistinguishable.
2. After authorization, `orderId` absent reads `meta.orderId` (the current turn), as today.
3. After authorization, `orderId` present but not found in that readable Thread throws `RpcError("order_not_in_thread", …)`. The message names the given ID, the Thread's current Order ID, and "omit orderId to read the current Order". When the given ID equals the Thread ID, say so. Never silently read a different Order: in a multi-turn Thread that would attribute another turn's answer to the requested one.
4. `order/result` (asker path) keeps its authorization. On a miss, only the caller identified as the current turn's asker (`meta.orderId`) or the requested Order's asker gets `order_not_in_thread` naming `meta.orderId`; any other caller keeps `not_found`. A miss never falls back to another caller's data.
5. HTTP `GET /api/threads/:id/result?orderId=` maps `order_not_in_thread` to `400 { error, message }`. The route carries `latestOrderId` only after the same authorization the RPC path applies; an unknown Thread stays `404 not_found`. RPC codes are extensible and an unknown code already maps to 400, so only the extra field is needed.
6. `cafe_result` in Pi/OMP and `cafe thread <id> --order <oid>` surface the new message instead of a bare "not found".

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
- With a `thread` argument, a waiting state applies only when its binding matches that Thread/Order and `open` is true. A matching dialog on another Order, or a closed Order, yields `stale` for the `waiting-input` claim; a live busy record on a closed Order yields `stale` for `working`. `stale` carries only the claim, never Thread/Order IDs, so a stale record cannot point a consumer at a closed Order.
- Without a `thread` argument (`cafe agents`, team roster, digest), a bound dialog is `waiting-input` exactly as today; the projection only adds the unbound/stale distinctions.
- `waitingFor.title` stays untrusted model text and is quoted only where consumers already quote it (`waitingText`).

Consumers switch with identical strings on paths that already agree: `cafe agents`, `cafe team status`, the `cafe thread` / `--order` wait line (its existing exact-ID guard becomes the `thread` argument), the Web agent card and conversation header, the observer digest, and `availabilityLabel` in the router. The daemon's `agentsView` and `/api/teams` roster keep their current fields; the projection decides display, not authorization.

## E3. Bound a terminal wait (#293)

Problem: a heartbeat refreshes `lastProgressAt`, so a target that reported a bound `waitingFor` can hold a unicast Order to the 6-hour hard cap while views say `working`. v4-25 §4 recorded this as an accepted limit ("deadlines are unchanged"); the ledger's r140 and the tester's 18-minute dialog show the cost is a member that looks healthy and never recovers.

Rules:

- **No new constant, no new config, no new deadline kind.** A target whose live `waitingFor` is bound to this exact Order no longer refreshes the Order's idle progress window. The existing `deadlineIdleMs` window (default = `unicastDeadlineMs`, 2 h) therefore fires as it would for a silent target, with a distinct reason: `waiting for input in its terminal`, `unavailable: true`.
- **The live fold only.** Heartbeats are never journaled; the failure is an ordinary journaled `order.failed` folded by the reducer, so replay stays identical to today and needs no dialog clock. The daemon passes a live-only `isWaitingForInput(agentId)` to `OrderContext`; replay's context returns false.
- **Heartbeats still hold the lease.** The ack lease is renewed as today (so the target is not failed as `lost (missed heartbeats)`); only the progress window stops advancing. The failure reason is therefore the true one.
- **Settlement is unchanged.** A unicast Order uses its existing fallback; a multicast target follows existing grace/deadline settlement; `collect: all` keeps recording deadline silence as skipped. `#332`'s admission checks are untouched. No new admission rule, no new skipped state.
- **Crash window.** A crash after the failure commits but before the fallback assignment is recorded keeps today's recovery behavior (the dispatch effect is dropped; the Order's recovery re-dispatches from folded state). Not a new guarantee.
- **Remote truth.** Only the Order-owning Host applies the failure, and only for a target it owns with a bound waiting report that matches this Order. A record restored from the registry cache is display evidence and never starts a clock; a reconnect that resends an old `since` is likewise display-only until a fresh live report arrives. A remote display keeps showing the last reported wait without claiming it is current.
- **Cancel** still closes the Order; `CancelResult.waiting` stays. For a TUI dialog cafe cannot dismiss, the receipt says the terminal is still waiting; for an abortable OMP `ask`, the existing abort runs. cafe never claims it pressed a key.

## E4. Consumer fact fallback for linked work (#350)

Problem: `projectTaskStatus` says `working` / `awaiting_report` but not which linked child failed or closed without an answer, so the front door relies on model wording.

Rules:

- `projectOrderResult` (shared by HTTP result, `order/result`, `observer/read`) adds one additive, bounded field built from the children it already loads for `taskStatus`:

```ts
children: Array<{ threadId: string; orderId: string; status: ThreadStatus; outcome: "replied" | "reported" | "failed" | "silent" | "open" }>
```

- `outcome` is derived from recorded facts only: `failed` when the child's status is `failed`; `open` when its status is open; otherwise `reported` if it has a final report, `replied` if it has a final reply, `silent` if it closed with neither.
- **Order and cap protect the failure, not the document order.** `failed` and `silent` entries are listed first, then `open`, then `replied`/`reported`; at most 50. When truncated, the response sets `childrenPartial: true`. A failed child can therefore never be pushed out by 50 completed ones.
- **Visibility.** On `observer/read`, each child entry is included only if the caller's existing roster channel rule also admits the child's channel; otherwise it is omitted and `childrenPartial: true` is set rather than exposing the ID. On `order/result` and HTTP result, the caller is the parent's asker and child IDs are already reachable through `/api/threads?parent=`; no additional filtering is added there. `taskStatus` aggregates without naming children and is unchanged.
- Consumers: `cafe ask` / `cafe wait` / `cafe thread --order` and the Web result header print "linked task <id> did not answer" for `failed` or `silent` children, bounded. Display of recorded facts, not an inference or wake.
- `taskStatus` values and `projectTaskStatus` are untouched. Older consumers ignore the field.
- `cafe_result` and the observer playbook add one sentence: evidence of write-back is `reports` / `finalReport` / `(result report)`, not `replies` length; a failed exact read is an evidence gap to report with the error, not a conclusion that the member did not write back.

## E5. Playbook text (minimal)

- Observer: distinguish "could not read it" from "did not report"; cite the exact Order; use `reports`/`finalReport` as write-back evidence.
- Front door: when a linked child failed or closed silently, say which one and that the result is incomplete.
- Keep the existing silent-recording and combined-urgent rules. No new question, Notice or queue semantics.

## Acceptance

1. **E1**: an authorized observer on a two-turn Thread gets `order_not_in_thread` for `{threadId, orderId: threadId}`, naming the latest Order ID and "omit orderId"; `{threadId}` reads the current Order and includes its `reports`. Unauthorized/stale-roster callers keep the single hidden message. A wrong-but-existing Order ID from another Thread is unreadable. HTTP maps to 400 with `latestOrderId` only for an authorized caller; unknown Thread stays 404. A regression test proves the old generic message is gone for the authorized case.
2. **E2**: one table test drives `projectWorkState` through idle / working / bound waiting / unbound waiting (`unboundPrompt`) / closed-Thread stale busy / closed-Thread stale waiting / `activeOrders: []`; CLI wait line, `cafe agents`, digest and router read the same results. A stale record never renders `waiting-input` and never carries Thread/Order IDs.
3. **E3**: in an isolated daemon with a short `deadlineIdleMs`, a target that reports a bound `waitingFor` and keeps heartbeating reaches that idle deadline (not the hard cap) and fails with `waiting for input in its terminal`; a unicast Order falls back; the state clears on reply, decline, close and cancel. A target waiting on another Order is unaffected. Heartbeats still prevent a `lost (missed heartbeats)` failure. A record restored on restart never starts a clock by itself. Replay of the journal reproduces the same failure with no dialog clock.
4. **E4**: a parent with two children, one failed and one done, returns `children` with the failed entry first; a child in a channel the observer cannot read is omitted and `childrenPartial: true` is set; `cafe thread --order` prints "linked task … did not answer"; a 60-child Order is capped at 50 with the failed/silent ones present; `taskStatus` values are unchanged.
5. **E3 regression**: ordinary heartbeating long tasks reach the existing idle/hard deadline; `#257` watchdog, `#332` settlement and v4-25's unbound/queued behaviors are unchanged.
6. `npm run typecheck`, the full suite, `routing:eval`, web check/build and `test:release` pass; the new protocol module has no daemon/runtime imports.

## Non-goals

- No protocol version bump, new feature advertisement, schema change or new journaled event type.
- No silent Order substitution in any reader.
- No forced unfreeze of a TUI dialog; cafe does not press keys.
- No new Notice path, observer wake, or required-review protocol field (#350's remaining release evidence and #392 stay separate).
- No change to `#332` publication gates or the `local-collection-v1` advertisement.
