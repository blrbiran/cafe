# One place decides what a new Order is

Round 199 · owner decision Q182 · no behaviour change · protocol 14 and schema 15 stay

## Problem

Every question, follow-up, linked task, escalation and replacement is created by `createOrderInner` in `daemon.ts`: 417 lines, 37 refusals. Since 2026-12-05 about 45 commits changed it and about 20 of those were fixes, the most of the eight large methods measured.

- Which of these a request is, is never said. Five booleans (`p.escalate`, `prior`, `linkedTask`, `linkedFollowup`, `replacing`) are combined again at each rule.
- The parent has seven names (`parent`, `named`, `working`, `current`, `linkedParent`, `effectiveParent`, `contextParentThreadId`), and which one a rule must use is known only from reading everything above it.
- The channel is decided in two places 90 lines apart, the second overwriting the first.
- The new Order and the replacement of an open one are two commit paths, interleaved by `if (replacing)`.
- Rules can only be tested through a running daemon, so combinations are tested one at a time, after a bug. `too_deep`, `parent_unavailable` and `clarification_required` have no test.

The first 250 lines contain no `await` and write nothing (the first write is `artifacts.commit`). The boundary this design draws already exists in time; it is only not drawn in the code.

## Design

Two steps. The first decides everything that follows from the request and from what is known now. The second routes, writes and sends, and asks nothing about the request's kind except whether it replaces an Order.

### 1. Decide: `domain/order-intake.ts`

`resolveIntake(request, caller, facts): Intake`. Synchronous. It writes nothing, reads only through `facts`, and throws `RpcError` to refuse.

```ts
interface Intake {
  /** question: a new Thread. task: a new linked Thread. escalation: a new linked Thread to who asked. turn: the next Order of `prior`. */
  kind: "question" | "task" | "escalation" | "turn";
  prior?: ThreadMeta;
  /** The still open Order of `prior` that this one takes the place of. */
  replaces?: Open;
  /** The parent Order recorded on this one, and its Order when this Home can read it. */
  parentOrderId?: string;
  parent?: Order;
  /** The parent's Thread. Present: linked work. Absent: `parentOrderId` only says where it came from. */
  parentThreadId?: string;
  toPerson: boolean;        // an escalation the person answers
  askedByOwner: boolean;    // the caller is the person who owns `parent`
  depth, chain, parentContext, rootContext, task, askedIn
}
```

One name per thing: `parent` is the Order this one hangs from, whether linked or only named. A name alone gives depth, chain and, when the person owns that Order, their attribution (`origin: human`, `parentOwnerVerified`); it gives no text of the parent, no task and no right to be there. That is today's behaviour.

The caller is one of: a person or connector (no connection), an unregistered connection, an Agent on its live connection, an Agent whose connection was superseded. The last one still has an `agentId` but none of an Agent's rights. `caller.agentId` is what it says, `caller.live` whether it holds.

Refusals, in today's order. This order is part of the behaviour, because callers read one refusal at a time:

1. The request itself: `empty_body`, `as`, a parent flag without its parent.
2. The named parent: cannot be read, is in another Thread, was deleted or withdrawn.
3. An escalation: `not_a_target`, then `parent_unavailable`.
4. The Thread: `not_found`, `clarification_required`, `channel_mismatch`.
5. Its link: `conflict`; the parent it already had cannot be read or is gone; the parent is cancelled (`conflict`); then `not_a_target` or `not_owner`.
6. Its last turn: `replaceQueuedOnly` alone, `stale_order`, `thread_busy`, `not_order_owner`, `order_started`.
7. `too_deep`, then an escalation's `channel_mismatch`.

Two refusals stay in the daemon, right after, in this order: a new channel that nobody would read (it needs a routing decision, which is then reused) and `task_stopped`.

`facts` is an interface of about ten reads. The daemon implements it with its existing methods; `missingLinkedParent` keeps the caller's own hint, which chooses its words. Reads stay lazy, and history is read last: an ordinary question reads no more than now.

The architecture test gets three more allowed imports, all free of I/O: `@cafe/protocol/names` (`workChannel`), `@cafe/protocol/peer` (`RpcError`) and `../summary.ts`.

### 2. The channel

`askedIn` is part of `Intake`: the Thread's channel for a turn, the parent's for an escalation, else the named one, else the asking Agent's first, else `default`. It scopes routing. `filedIn(intake, request, caller, target)` in the same module says where the conversation goes once an explicit address resolved to an Agent. It moves only a new Thread without a named channel: a person's question to `workChannel(target)`, an Agent's question or a linked task to the target's team channel. An asker that this machine does not know counts as a person.

### 3. Do: `daemon.ts`

- `createOrderInner` becomes the outline: resolve, the two daemon refusals, compose the Order, commit, deliver.
- `commitCreation`: tracked first, then recorded, so that what the event replays finds the Order; a failed write untracks it and drops the carried route.
- `commitReplacement`: route, check again, then record and track without an `await` between. The route is its only `await`. Its checks after it, in today's order: admission, stopped task, the requester's connection; the old Order still open and current; a target and time left; then after the assignments are prepared: admission, task and connection again; the old Order still current; not started; time left; targets and payloads unchanged; files unchanged; the parent still there.
- The rest is shared: wait for the router if the route is not known, record it, arm the deadline, dispatch.

## What stays the same

Every refusal's code, text and precedence; every field of the Order; the events written and their sequence. If a rule looks wrong while it is moved, it is noted for the owner, not changed here.

## Proof

- **Before the change**, a script records what today's code does in a real daemon for 293,000 combinations of 12 callers, 19 Threads, 36 parents, escalation, the task under way, 7 targets, 5 channels, 5 forms of replacement and 9 other options. It stops each request at its first write, so nothing changes between two of them and the whole run takes 20 s. A record is the refusal's code and text, or every field of the composed Order with symbolic names for known IDs (which parent was chosen stays visible). Two runs of today's code give identical files. The new code must give that same file. The Threads include: a turn open here, open and not started, a child whose parent Thread has a later turn, a child of a cancelled, stopped or deleted parent, a clarification, a parent only known from the journal, parents from another Home (reachable, not reachable, withdrawn), and a parent at the depth limit.
- The script is not kept: its record is only meaningful against the old code. `tests/order-intake.test.ts` keeps the rules as a table over plain objects, including pairs of simultaneous faults, because precedence is what a later edit breaks first.
- What the record does not see, the commit, has tests: `edit-queued-order`, `thread-delete`, `cancel-cascade`, `host-assignment-relay`, `order-started`.
- The full suite, the release smoke test, `check:web`, and `check-machines.ts` on this machine and with the Linux VM.

## Not in this round

Other large methods of `daemon.ts`; splitting the file by size; the routing functions (`explicitDecision`, `routeKnown`); any new behaviour.

## Independent review

One review before the plan. It found that the first draft's four steps changed the precedence of three refusals, that a parent that is only named also carries the owner's attribution, and that a flat result is simpler than nested kinds. All three are in the text above.
