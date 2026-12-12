# Local Order collection implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task by task.

**Goal** Deliver finals from acknowledged slow members on a negotiated local `any` Order.

**Architecture** The owner commits the policy with the normalized delivery route. The owner uses one deadline and admission rule for timers, incoming events, recovery and delivery. CLI negotiation is the last task so incomplete policy handling stays unavailable to customers.

**Tech stack** TypeScript, SQLite, Cafe protocol 7, Vitest.

**Spec** [Multicast result collection](../specs/2026-12-12-cafe-multicast-collection-design.md). Round 116 ingress is complete. The Round 117 experiment applied the policy to legacy Orders, so it was reverted. The independent review narrowed the release to CLI, local shared-body delivery on Root or standalone, and owner-proven eligibility.

**Release hold (Round 118).** The implementation is exercised by isolated tests that enable the capability on their daemon instance. The shipping daemon neither advertises nor honors the request marker. A protocol-7 predecessor accepts post-close plaintext finals that the new owner would refuse, even if all policy Orders have drained. Before advertising, review an old-writer refusal that applies to any Home that committed the policy and prove it with installed binaries, including managed update, automatic fallback, explicit rollback, manual start and immutable backup recovery. A schema boundary that old daemons already refuse is a candidate; an updater-only flag does not protect manual starts. Do not reuse the unrelated #392 schema candidate without a release decision.

## Global constraints

- Keep legacy `any`, omission and `all` unchanged when no policy was committed. Preserve the `collect` field and request marker presence under an idempotency key.
- Enable only explicit `any`, with at least two exact assignments all bound to the owner Host, shared body, and no Root relay in the delivery path. Keep unicast, follow-ups with private parts and explicit `all` on their existing paths.
- The caller uses the policy actually returned. Never automatically resubmit the Order if feature discovery and creation hit different daemons.
- Keep linked work and explicit reports independent of target settlement. Drain policy Orders before downgrading to an owner that cannot resume them.

## Tasks

### 1. Freeze the policy at route commit

- [ ] Add a versioned marker to `CreateOrderParams` in `packages/protocol/src/index.ts` and an optional settlement policy to the public route carrier. Keep the marker out of `Order` and the assignment hash. Expose the committed policy and route deadline on the creation response. Handle create, route and replace carriers with the same eligibility predicate.
- [ ] Pin the exact deadline and grace interval for the policy in `packages/daemon/src/domain/order-core.ts`. Check `routeDeadlines`, `withDeadline` and `resume` for the old defaults and immutable policy behavior.
- [ ] In `tests/routing-grace.test.ts` and `tests/caller-identity.test.ts`, cover legacy clients, explicit `all`, single target, private variants, relay and keyed retries. Check the same route viewed before and after a restart with different timing configuration.

### 2. Serialize cutoff and admission on the owner

- [ ] Add owner cutoff handling beside `reduceOrder` and call it from the order shell and the owner admission path before ACK, ordinary final, override or delivery can cross a boundary. Keep the first accepted final's grace boundary after it fires. Apply the earlier boundary first, and favor deadline on a tie. Grace skips only a target lacking committed receipt. Deadline fails outstanding acknowledged targets.
- [ ] At `agentEvent`/`writeRecordedEvent` and `acceptAgentFinal`, gate ordinary finals for the policy on current assignment, exact Order, and committed terminal status before accepted content reaches projections. Preserve the separate operator override authorization and explicit report paths. Normalize a first eligible heartbeat into a deduplicated ACK. Leave periodic heartbeat writes unchanged.
- [ ] Test cutoff ties, delayed timers, duplicate finals, wrong assignment, cancel, replace and a late final after one target is skipped but the Order stays open. Check rejection at the stream and exact result surface, not just the reducer state.

### 3. Recover before waking delivery

- [ ] In `recover` and `orders/shell.ts`, use the committed policy, ordered owner evidence, and existing terminal rows to reconstruct state. Gate new ingress during recovery. Replay only eligible staged evidence, recognize a committed cancel/replace first, finish overdue dispositions, and resume only remaining deliveries. Apply the delivery eligibility check after async handoffs as well.
- [ ] Simulate process interruption after raw final, first accepted final, partial skip, cancel before close and replacement. Prove raw staging alone cannot defeat cutoff. Confirm no repeated or missing dispositions and no terminal redelivery on restart.

### 4. Negotiate from the CLI and verify through normal entry points

- [ ] Advertise the capability only once tasks 1–3 pass. Send the marker from `packages/cli/src/groups/orders.ts` only for explicit `any` after daemon capability detection. Update help to explain that an acknowledged target can hold the Order until the deadline for this policy. Unsupported routes retain their previous behavior.
- [ ] A real CLI blocking ask shows both finals before one close when the slower recipient answers after three grace intervals. Compare the HTTP and authenticated Agent exact reads for the same accepted set. Include true silence, deadline and superseding follow-up controls. Run the focused tests, typecheck and full suite with `--maxWorkers=2`.

Automatic collection for splits, MCP/Pi/OMP negotiation and installed cross-Host compatibility remain follow-on releases.
