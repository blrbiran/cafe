# Cafe: replaying legacy history from the Root (#376)

Status: draft rev.1 (Round 156) · Issue: #376 (P0) · Scope: one receive rule on a child Host, one dedupe, one health detail. No schema or protocol change.

## 1. Problem

A child Host that replays the Root's journal over the authenticated TLS log link (link mode `fromRoot`) refuses legacy rows with `bad_identity`. Field case: 8 of 4,453 refused on ssh1; on an empty child, about 1,323 of the Root's 1,602 rows with `event_host_id IS NULL` would be refused. Two checks refuse them:

- **Owner evidence** (`missingOwnerEvidence`). `isRecordedOwner()` needs `creation.eventHostId`. The Root's legacy `order.created` has none, so every later `order.routed`, `order.closed`, `order.cancelled` and `order.failed` is refused as "only the recorded Order owner Host may emit this transition".
- **Assignment evidence** (`missingAssignmentEvidence`). Legacy agent events (`order.delivered`, `order.acked`, `order.replied`, `order.heartbeat`, `order.declined`, `order.failed`) carry no `assignmentId`. Legacy creations and routes carry no `assignments`, so nothing can be recovered.

A third case: the child holds a synthetic `<orderId>:created` row, written by the original scaffold's `adoptOrder` (removed in 8f7d020). The Root's canonical creation of the same Order differs only in `eventId` and envelope fields, and is refused as "Order creation conflicts with the journal".

Each refusal is counted (`replication.skipped.bad_identity`). The log position still moves past it, so the gap is permanent and shows only as a count.

## 2. What is true about these rows (evidence, Round 156)

All event inserts go through `Store.insertEventRow`. It has two writers:

- `appendEvent`, reached through `recordEvent` and the child-only clarification catch-up;
- the one-time JSONL import (`importJournal`, at most once per home).

**On a Root in TLS mode** (`tlsContext.network` is always true there; index.ts refuses a TLS Root without a network):

- **Locally built events.** Every local builder sets `eventHostId` (Order creation and routing, agent ack/reply/report, `subthread.closed`, operator report).
- **Peer events.**
  - A plaintext Host link is refused (`refusePlaintextLink`), so every peer link has a `hostIdentity`.
  - The source check requires `env.eventHostId === link.hostId`; an event without `eventHostId` is `bad_identity`.
  - The evidence checks then run.
  - A TLS child's log sends only rows it originated itself.

**So a TLS Root cannot write a row without `eventHostId` today.** Such rows on a Root come only from:

1. older releases;
2. any release running with `security.mode: plaintext`, where neither `eventHostId` nor peer evidence exists. Its own builders and its plaintext children write without either;
3. the one-time JSONL import of an older home.

In all three cases the Root accepted the row without authenticating its origin. From then on it is the Root's history, shown by the Root to every reader (Web, API, other Hosts' live views).

## 3. Decision

### 3.1 History the Root relays is Root-attested

On a child Host, an event that arrives as **log history from the authenticated Root** is accepted without the per-event owner and assignment evidence checks when it carries **no `eventHostId`**. All three conditions must hold:

- `opts.log.mode === "fromRoot"`;
- `opts.from.hostIdentity.hostId === this.rootHostId`;
- `env.eventHostId` is absent.

Every other check still runs: schema parse, the tombstone, the retention horizon, the orphan judgment and the stored-already short-circuit. Order of checks and staging are otherwise unchanged.

**Why this is safe.** The child's re-check of such a row can reject only what the Root already accepted and shows to everyone. It cannot keep anything out of the network. Authority in the star topology rests with the Root, and the link that delivers the row is the authenticated uplink.

The rule does not apply in four places:

- **Live relay from the Root** (no `opts.log`). That path serves current traffic, and current traffic on a TLS network always carries `eventHostId`.
- **Events with `eventHostId`.** They keep every check. The exempt shape is defined by the field's absence alone.
- **Links from children, and direct peer links.**
- **The Root itself.** It never receives `fromRoot`.

**Why this does not widen the online rule.** Online checks run exactly as before for every event that can be produced on a TLS network today.

### 3.2 One creation per Order

Skipping the owner check must not let a second creation of an already-known Order be written. In the Root-attested branch, an `order.created` or `order.replaced` whose Order already has a creation here is handled by a single rule (`sameCreation(previous, incoming)`):

- **Same creation: consume, write nothing.** The two rows describe the same creation when their `event.type`, `orderId` and `threadId` are equal and their `event.order` payloads are equal under `canonicalJson`. Differences in `eventId`, `originHost`, `originSeq`, `at`, the route fields of the event and `eventHostId` are ignored. This is the synthetic `<orderId>:created` case.
- **Different creation: reject** with `event_conflict` and the diagnostic of §3.3. Two different Orders under one ID is corruption, not history.

The live (non-attested) path keeps its strict comparison.

### 3.3 Refusals are visible by Thread and event

`replication.skipped` keeps its counts. `/api/health` adds `replication.recentRejections`: the last 20 refusals of received events. Each entry has `threadId`, `eventId`, `type`, `code`, `from` (the peer name) and `at`. The ring is kept in memory and reset at restart.

The log position semantics do not change: §3.1 removes the deterministic legacy refusals, and anything still refused is now named, not only counted.

## 4. Out of scope

- **Agent events with `eventHostId` but no `assignmentId`.** These are written when an Order created under plaintext is still open after a switch to TLS. They are still refused. They are rare and not legacy-shaped; record them if seen.
- **Repairing what a child already skipped.** A child whose position already passed refused rows does not re-request them. The existing repair (`log/prior`, orphan repair) refetches a Thread when it is detected as missing. Forcing a full re-replay is a separate operation.
- **No `event_host_id` backfill, no v13, no importer.** NULL stays a valid state (plaintext writes it today).

## 5. Tests (red first)

1. **Owner-only transition.** A child receives, as `fromRoot` log entries over an authenticated uplink, a legacy `order.created` and `order.routed`, then `order.closed`, none with `eventHostId`. All three are stored and nothing is skipped. The same envelopes delivered as live relay (no `log`) are still refused.
2. **Agent events.** Legacy `order.delivered`, `order.acked` and `order.replied` with no `assignmentId` are stored on the `fromRoot` log path.
3. **Synthetic creation.** The child holds `<orderId>:created`. The Root's canonical creation is consumed: one creation row stays and nothing is skipped. A different `order` body under the same `orderId` is refused with `event_conflict` and appears in `recentRejections`.
4. **Fields that keep the checks.** A `fromRoot` log entry that has `eventHostId` keeps every check. A plaintext-origin row arriving from a child link (not `fromRoot`) is unaffected.
5. **Regression.** `tests/log-*`, `tests/log-orphan*`, `tests/recovery-delivery*`, `tests/host-event-auth*` and `tests/replication-*` pass. The multi-Host stress gate passes (`npm run test:stress`), since this changes the replication receive path.

## 6. Acceptance mapping (ledger #376)

| # | Criterion | How this design meets it |
|---|---|---|
| 1 | Replay has no deterministic refusals; any refusal is named in health | §3.1, §3.3 |
| 2 | Owner-only transitions with a NULL host | Accepted when Root-attested; evidence still preferred when `eventHostId` exists |
| 3 | Synthetic creation does not conflict | §3.2 |
| 4 | NULL is not a failure condition | For Root-attested history; plaintext still writes NULL, which is valid |
| 5 | The 743 legacy agent events | Accepted as Root-attested (an independent basis, not a backfill) |
| 6 | No v13 and no write amplification | Satisfied |
| 7 | Regression suites pass; failures are not silent | Satisfied; see §3.3 |
| 8 | Field reconciliation with the authorized dual backup | Replaced by the proof in §2, which shows from the code that a TLS Root cannot write these rows today. The read-only reconciliation stays available as a check, but no longer gates the fix. Owner decision, Round 156. |
