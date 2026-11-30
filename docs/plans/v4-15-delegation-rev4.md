# Plan — v4-15 rev.4 implementation (#120, #197)

Source spec: `docs/specs/v4-15-delegation-lifecycle-rev4.md`. Work only in
`packages/pi-extension/src/index.ts` (+ tests). **No daemon change** — the authorization is already
in `createOrderInner` (`parentAgentDelivery` via `wasDelivered`).

## Stage 1 — delegation binding + explicit parent IDs on `cafe_ask`

1. Session state near the other `let current`/`let queue` declarations:
   `let delegation: { parentThreadId: string; parentOrderId: string; childThreadId: string; wokeAt?: number } | undefined;`
   and `let lastDelegationWake?: string` (childThreadId last woken) for the stale guard.
2. `cafe_ask` parameters: add optional `parentThreadId`, `parentOrderId`.
   - Relax the guard: `delegate` requires `to` and one of {`current` present, explicit parent IDs}:
     `if (params.delegate && (!params.to || params.threadId || params.escalate || params.broadcast)) throw`.
     Then `const parentThreadId = params.parentThreadId ?? current?.handle.order.threadId;`
     `const parentOrderId = params.parentOrderId ?? current?.handle.order.orderId;`
     If `delegate` and either is missing → throw (today's behaviour when no `current`).
   - After a successful delegate (`res`), set `delegation = { parentThreadId, parentOrderId, childThreadId: res.threadId }` **only when** these are the IDs we created it from.
   - Pass `parentThreadId/parentOrderId` to `c.ask(...)` as it does today (the client already sends them).

## Stage 2 — wake once on the child's close

3. In `onThreadEvent`, before the generic `asked` handling, add: if `delegation` and
   `env.threadId === delegation.childThreadId` and `env.event.type === "order.closed"` and
   `lastDelegationWake !== delegation.childThreadId`:
   - set `lastDelegationWake = delegation.childThreadId`;
   - `delegation.wokeAt = Date.now()`;
   - send one `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })` whose text is the
     child body (#250 already renders it via `describeThreadEvent`) plus the binding line naming
     `parentThreadId`/`parentOrderId` and the two ways to continue (delegate with explicit IDs, or
     `finalResult:true`).
   - Do not double-wake on `order.final-accepted`.

## Stage 3 — report fallback in `cafe_reply`

4. In `cafe_reply` `finalResult` branch: when `!current` (or `current` not seen/frozen) **and**
   `delegation` exists **and** the parent is closed **and** `delegation.childThreadId === lastDelegationWake`
   (guard), call `requireClient().report({ threadId: delegation.parentThreadId, orderId: delegation.parentOrderId, text })`
   and return "Report added…". Otherwise keep today's error ("No active human Cafe Order to finalize").

## Stage 4 — docs

5. Playbook orchestrator line: replace the vague "Send interim progress while delegated work is
   pending…" with an explicit multi-step recipe (delegate with `delegate:true`; when a child finishes
   you are woken; delegate the next step with the parent IDs from the wake, or `finalResult:true` to
   report). Keep it one or two lines.

## Stage 5 — verification

- `npm run typecheck`, `npm run check --workspace @cafe/web` (web untouched but cheap).
- New/updated tests (Stage 1-3): `tests/pi-extension.test.ts`, `tests/result-closure.test.ts`.
- Full suite twice; `routing:eval`; `test:release` if packaging changed (it does not).

## Risks / stop conditions

- If `parentAgentDelivery` refuses a closed-parent child in a test, STOP — the spec's core fact is
  wrong and rev.4 must be revisited.
- If the wake can't `deliverAs: followUp` while the front door is mid-turn, queue the wake as
  `triggerTurn: true` (it coalesces behind the current turn like an Order).