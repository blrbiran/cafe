# Cafe: replaying legacy history from the Root (#376)

Status: rev.2 after one independent review (Round 156; §7) · Issue: #376 (P0) · Scope: one receive rule on a child Host, one dedupe, one health detail. No schema or protocol change.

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
3. the one-time JSONL import of an older home;
4. once this ships, a child that accepted Root-attested rows and is later made the Root (still the old Root's history).

In all three cases the Root accepted the row without authenticating its origin. From then on it is the Root's history, shown by the Root to every reader (Web, API, other Hosts' live views).

## 3. Decision

### 3.1 History the Root relays is Root-attested

On a child, an event received as **log history from the authenticated Root** — `opts.log.mode === "fromRoot"`, `opts.from.hostIdentity.hostId === this.rootHostId` — that carries **no `eventHostId`** is *Root-attested*. For it, and only for it, the **provenance** evidence is not re-derived (review I-1):

- `isRecordedOwner` (owner-only transitions) is not required;
- the strict creation comparison is replaced by §3.2;
- `missingAssignmentEvidence`'s assignment and delivery lookups are not required.

Every **shape** check still runs: creation identity vs the envelope, `publicRoute` on creations and routes, terminal `order.closed` status, public `order.assigned` references, an operator actor on overrides; and schema parse, tombstone, horizon, orphan, stored-already as before. A Root-attested transition whose Order has **no creation here** is refused (`bad_identity`, "no creation of this Order here"), not staged: the log arrives in the Root's row order, so a missing creation means the creation itself was refused, and staging would lose the exemption anyway (`pending_events` does not remember the link; M-2).

Safety: the child's re-check of such a row can only refuse what the Root already accepted and shows to everyone; it keeps nothing out of the network. The link mode is the child's own (its uplink), not something a sender declares, and the uplink hello is checked against the pinned `rootHostId`. Live relay, events with `eventHostId`, child and direct links, and the Root itself are unchanged.

### 3.2 One creation per Order

A Root-attested `order.created`/`order.replaced` whose Order already has a creation here is **consumed** (nothing written) when it is the same creation, else **refused** with `StorageConflict("event_conflict")` (counted, never a retry; M-1). Same creation:

- the held row is a scaffold synthetic (`eventId === ${orderId}:created`, no `eventHostId`) and `orderId`, `threadId`, `order.from.host` and `order.createdAt` match (review I-4: the relayed order the scaffold stored may differ in later-added fields, so its body is not compared); or
- otherwise, `event.order` is equal under `canonicalJson` (envelope fields, `eventId` and route ignored).

Writing a second creation is never allowed: `facts.creation` returns the newest one, so it would silently become the Order's creation.

### 3.3 `subthread.closed` from the parent's owner (review I-3)

`subthread.closed` is refused on every Host link today, so the parent owner's own row never reaches other Hosts. It is accepted from a peer when its origin is the recorded owner of the Order it is written under (`isRecordedOwner(env, creation)`); Root-attested legacy rows follow §3.1.

### 3.4 Refusals are named in health

`/api/health.replication.recentRejections`: the last 20 refusals of received events, fed in `applyReceived` where returned and thrown refusals meet: `threadId`, `eventId`, `type`, `code`, `message`, `from`, `at`. Expected codes (`tombstoned`, `orphan`, `orphan_expired`) are left out. In memory.

### 3.5 One replay of the Root's history after the upgrade (review I-2)

A child that already moved its `fromRoot` position past refused rows (the field case) never gets them back. On the first start of this release a child resets its `fromRoot` receive position to 0 once (a kv mark, never repeated). Rows it holds are consumed by one key read each (`logScan.holds`); the refused ones are now stored. Legacy rows staged in `pending_events` by earlier runs are dropped by the replay check as before and come back through this replay (M-2).

## 4. Out of scope

- Agent events with `eventHostId` but no `assignmentId` (an Order created under plaintext, still open after a switch to TLS) are still refused: rare, not legacy-shaped.
- **No `event_host_id` backfill, no v13, no importer.** NULL stays a valid state (plaintext writes it today).

## 5. Tests (red first)

1. **Owner-only transition.** A child receives, as `fromRoot` log entries over an authenticated uplink, a legacy `order.created` and `order.routed`, then `order.closed`, none with `eventHostId`. All three are stored and nothing is skipped. The same envelopes delivered as live relay (no `log`) are still refused.
2. **Agent events.** Legacy `order.delivered`, `order.acked` and `order.replied` with no `assignmentId` are stored on the `fromRoot` log path.
3. **Synthetic creation.** The child holds a scaffold-shaped `<orderId>:created` whose order differs in a later-added field; the Root's canonical creation is consumed: one creation row stays. A different creation is refused as `event_conflict` (counted, link not stalled) and listed in `recentRejections`.
6. **Shape checks** still refuse a malformed Root-attested event; a Root-attested transition with no creation here is refused, not staged.
7. **`subthread.closed`** from the parent owner Host is accepted over a link; from another Host refused.
8. **One-time replay**: a child whose `fromRoot` position is past refused rows gets them on the first start of this release, and only once.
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

## 7. Review log

**Review 1 (independent subagent, Round 156): approve with changes.** §2 verified (TLS Root builders, plaintext refusal, source check, child-only catch-ups, `scanOwnOrigin`; `fromRoot` is the child's own link mode, pinned to `rootHostId`). Adopted: I-1 narrow the exemption to provenance, keep shape checks, refuse a transition without a creation (§3.1); I-2 one-time `fromRoot` replay (§3.5); I-3 `subthread.closed` from the parent owner (§3.3); I-4 synthetic creation recognised by shape (§3.2); M-1 `StorageConflict` for `event_conflict`; M-2 staged legacy rows (§3.5); M-3 one feed point, message, expected codes left out (§3.4); MINOR fourth source (§2). The ssh1 snapshot count for I-4 needs the field backup; the shape rule makes it unnecessary for correctness.
