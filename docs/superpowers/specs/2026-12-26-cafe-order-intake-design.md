# One place decides what a new Order is

Round 199 · owner decision Q182 · no behaviour change · protocol 14 and schema 15 stay

## Problem

Every question, follow-up, linked task, escalation and replacement is created by `createOrderInner` in `daemon.ts`: 419 lines, 34 refusals. Since 2026-12-05 about 45 commits changed it and about 20 of those were fixes, the most of the eight large methods measured.

- Which of these a request is, is never said. Five booleans (`p.escalate`, `prior`, `linkedTask`, `linkedFollowup`, `replacing`) are combined again at each rule.
- The parent has seven names (`parent`, `named`, `working`, `current`, `linkedParent`, `effectiveParent`, `contextParentThreadId`), and which one a rule must use is known only from reading everything above it.
- The channel is decided in two places 90 lines apart, the second overwriting the first.
- The new Order and the replacement of an open one are two commit paths, interleaved by `if (replacing)`.
- Rules can only be tested through a running daemon, so combinations are tested one at a time, after a bug. `too_deep`, `parent_unavailable` and `clarification_required` have no test.

The first 250 lines contain no `await` and write nothing. The boundary this design draws already exists in time; it is only not drawn in the code.

## Design

Two steps. The first decides everything that follows from the request and from what is known now. The second routes, writes and sends, and asks no question about the request's kind except whether it replaces an Order.

### 1. Decide: `domain/order-intake.ts`

`resolveIntake(request, caller, facts): Intake`. Synchronous. It writes nothing and reads only through `facts`. It throws `RpcError` to refuse. Like the rest of `domain/`, it imports only `@cafe/protocol` and its siblings.

```ts
/** What a request is. Everything else follows from this. */
type Place =
  | { kind: "question" }                             // a new Thread
  | { kind: "task"; link: Link }                     // a new linked Thread
  | { kind: "escalation"; link: Link; toPerson: boolean } // a new linked Thread to who asked
  | { kind: "turn"; prior: ThreadMeta; link?: Link; replaces?: Open }; // the next turn of a Thread

/** The parent Order this one hangs from, proven to exist. One name for it, everywhere. */
interface Link { order: Order; threadId: string }

interface Intake {
  place: Place;
  /** Parent Order ID to record. Without a `link` it is provenance only and grants nothing. */
  parentOrderId?: string;
  /** Depth, chain, contexts, task, attribution: what the Order inherits. */
  ...
}
```

A provenance-only `parentOrderId` (legacy; it may name an Order this Host no longer has) is not a `Link`. It still gives depth and chain when the Order is known, as now.

The steps run in this order, each a small function over the result of the one before:

1. `placeOf`: which kind, its Thread and its parent. All `unknown_parent`, `conflict`, `not_found`, `channel_mismatch` refusals.
2. `authorize`: may this caller do that? `not_a_target`, `not_owner`, a cancelled parent, a stopped task.
3. `turnOf`: is the last turn over, or is it replaced? `thread_busy`, `stale_order`, `order_started`, `not_order_owner`.
4. `inherit`: depth, chain, the parent's and the root's text, the task it joins.

`facts` is an interface of about a dozen reads (the Order of an ID, a Thread's meta, whether an Order was delivered to the caller, how an Order ended, …). The daemon implements it with its existing methods. Reads stay lazy: an ordinary question reads no more than now.

### 2. The channel: `intakeChannel(place, asker, request, target?)`

One function, in the same module, for both moments:

- without a target: where the question is asked, which scopes routing;
- with the agent an explicit address resolved to: where the conversation is filed.

A turn and an escalation stay in their Thread's channel. A named channel wins. Otherwise a person's question goes to `workChannel(target)`, and an agent's question or a linked task goes to the target's team channel, else stays with the asker.

### 3. Do: `daemon.ts`

- `createOrderInner` becomes the outline: resolve, compose the Order, commit, deliver.
- `commitCreation` and `commitReplacement` are separate methods. Each returns the `Tracking` and the route, if it is known.
- `deliverRoute` is the shared rest: wait for the router if needed, record the route, arm the deadline, dispatch.
- A check that must hold at the commit runs again there, after every `await`, exactly where it does now: admission, a stopped task, a withdrawn parent, "not started yet", the replaced Order still open and still the current turn.

## What stays the same

Every refusal's code, text and precedence; every field of the Order; the events written and their sequence; reads per ordinary question. If a rule looks wrong while it is moved, it is noted for the owner, not changed here.

## Proof

- **Before the change**, a matrix test against a real daemon records what today's code does for every combination of: caller (this Home's person, another person, no credential, a recipient of the parent, another agent), Thread (none, unknown, answered, open, a linked child, a clarification), parent (none, unknown, linked, provenance only, wrong Thread, cancelled), escalate, target, channel, notice, replace and replace-queued-only. The result of each is either the refusal or the created Order without IDs and times. The new code must give the same record. The record is a means for this round and is not kept in the repository.
- The rules are then covered by a table test of `resolveIntake` with plain objects, including the three refusals without a test.
- The architecture test covers the new file by itself.
- The full suite, the release smoke test, `check:web` and `check-machines.ts` on this machine and with the Linux VM.

## Not in this round

Other large methods of `daemon.ts`; splitting the file by size; the routing functions (`explicitDecision`, `routeKnown`); any new behaviour.
