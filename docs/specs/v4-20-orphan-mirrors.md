# v4-20 — A mirror whose owning Host is gone (#154 step 2)

Status: owner decisions taken (2026-12-01, round 46): Q1 = 24 h, Q2 = CLI first, Web entry
built in the same round from a prototype (reviewed by the owner afterwards). Step 1 (round 44)
made `cafe cancel` on a mirror say `owned_elsewhere` and name the owner Host. The "Design" section
below is the implementation contract; it narrows the proposal where the code made it simpler.

## Problem

A Thread's Order is owned by the Host that created it (`from.host`). Other Hosts hold a replicated
copy (a mirror). Only the owner can cancel, resume or close the Order; a mirror follows the owner's
events. If the owner Host is gone for good (machine retired, disk wiped, `cafe host forget`), every
mirror of its open Orders stays `working` forever:

- the person's lists show it "in progress" with no way to end it;
- `cafe cancel` correctly refuses (`owned_elsewhere`), so nothing the person can do changes it;
- `recover()` logs "skipped N open order(s) owned by another Host" on every start.

## Constraints (decided earlier, do not undo)

- **Never a fabricated terminal event.** A mirror must not write `order.closed`/`order.cancelled`
  for an Order it does not own: if the owner comes back, two histories would disagree, and a
  `done`/`cancelled` the owner never wrote is a lie in the journal.
- **Forgetting a Host is not a ban** (v4-8): the Host may come back with the token.
- Nothing is deleted automatically.

## Proposal

1. **Show it (derived, no new events).** A mirror whose owner Host has been offline for longer than
   `mirrorStaleAfterHours` (default 24) — or is forgotten — is shown as **"waiting on <Host>
   (offline since …)"**, not "in progress": its own bucket in the Web list, a line in
   `cafe thread`, and a `doctor` warn `mirrors: N open copies wait on offline Hosts (oldest …)`
   with the next command. Purely a projection of `from.host` + the Host's `lastSeen`.
2. **Let the person set it aside (explicit, local, reversible).**
   `cafe thread <id> --abandon-copy` (operator credential, this Host only) appends a local
   annotation event `mirror.abandoned { ownerHost, by, at }` to the mirror. It is **not** a close:
   `status` stays what the owner last said. Readers treat an abandoned copy as closed for listing,
   recovery and "in progress" counts, and show "set aside on <date> (owner <Host> unreachable)".
   Refused while the owner Host is online (cancel there instead).
3. **The owner always wins.** If the owner Host returns and replicates any later event for that
   Order, the copy is live again (the annotation stays for audit, the list shows the owner's state).
   A real `order.closed` from the owner supersedes everything.
4. **Bulk form.** `cafe host forget <host>` reports how many open copies that Host owned and prints
   `cafe threads --owned-by <host> --abandon-copies` (dry run unless `--yes`), consistent with
   `cafe prune`.
5. **Deleting** an abandoned copy is the existing `cafe thread <id> --rm`, which today refuses open
   Threads; it accepts an abandoned copy.

## Questions for the owner

- Q1: threshold 24 h for "waiting on an offline Host" — or only when the Host is forgotten?
  (Recommend 24 h: a forgotten Host is the clear case, but a retired laptop is rarely forgotten.)
- Q2: should `--abandon-copy` also be offered in the Web (Thread menu, behind a confirm)? Needs a
  prototype first (Web rule). Recommend CLI first, Web later.

## Acceptance

1. A mirror of an offline (> threshold) or forgotten Host's open Order is not counted "in progress"
   and is labelled with the owner and since when; doctor warns with the count and the command.
2. `--abandon-copy` on such a mirror records `mirror.abandoned`, removes it from in-progress lists
   and from `recover()`'s skipped count, and never writes `order.closed`/`order.cancelled`.
3. Refused while the owner is online; refused on an Order this Host owns (use `cafe cancel`).
4. When the owner returns and replicates a newer event, the copy shows the owner's state again.
5. `cafe thread <id> --rm` deletes an abandoned copy; it still refuses a live open Thread.

## Design (round 46, implementation contract — revised after the independent review)

The first draft keyed everything on the copy's `lastActivityAt`. Review showed that time moves on
other Hosts' events (a target's heartbeats fan out to the Root and the target's Host), comes from
other Hosts' clocks, and can move backwards with a backfill. The design below uses only local
facts: whether the owner Host is online, and when this Host last saw it.

**Owner.** The current Order's `from.host`, never the Thread's first asker. `knownOrders` is in
memory, trimmed, and not filled for copies by `recover()`, so `updateMeta` persists it on the meta
as `orderHost` on every new turn (`order.created`/`order.replaced`); readers use
`meta.orderHost ?? meta.from.host` (older rows have no follow-up from another Host to tell apart).
`forgotten` is in memory: after a Root restart a forgotten Host's copies wait only once the
`hostSeen` threshold passes again (accepted; the copies stay honest meanwhile).

**Is the owner online? (`ownerState(host)` → `online | offline | unknown`)**
- Root: `daemonRecords.get(host)?.online`.
- Child: the Root's daemon list (`daemonsChanged` already carries `online`; the child now keeps
  it in memory next to `peerUrls`). While the child's Root is offline the answer is `unknown`.
- `unknown` never makes a copy wait and refuses a set-aside (`owner_unknown`).

**When was the owner last seen? (`hostSeen`, kv, local clock only)** Updated (throttled to once a
minute per Host) when a Host connects, disconnects, appears online in the Root's list, or emits
any event this Host receives (`env.host`). A Host never seen since this feature shipped falls back
to this daemon's start time, so a restart never makes copies wait at once (a grace period of
`mirrorStaleMs` after start).

**Waiting.** An open copy (`routing|delivering|working`, owner ≠ this Host) whose owner is
`offline` and either was forgotten on this Root, or `now - hostSeen(owner) >= timing.mirrorStaleMs`
(24 h).

**Set aside.** kv `abandonedMirrors[threadId] = { orderId, owner, markedAt, by }`. It applies while
the Thread's current `orderId` matches, the Thread is open, and the owner is not `online`. The
owner coming back online is enough to make the copy live again (it can then cancel or finish it);
no clock comparison. If the owner disappears again with the same Order, the person's mark applies
again. A mark whose `orderId` no longer matches, or whose Thread closed or was deleted/pruned, is
removed lazily on read and by `prune`/`--rm`.
- Allowed only on a copy that is `waiting` (owner offline past the threshold, or forgotten), so a
  laptop asleep for five minutes cannot be set aside.
- It never unlocks a follow-up or `--replace` on that Thread (`thread_busy` stays): a new turn here
  would give one Thread two open Orders when the owner returns (§4 v4-11).
- It is read-only for the network: no event, no relay, no backfill.

**Projection.** One helper `withMirror(meta)` adds `ThreadMeta.mirror` and is used by every read
path: `projectTaskMetas()` (snapshot, lists, search, channel pages, thread detail) **and** the live
UI push (`withClarificationState` path), so a card does not flicker back to "in progress".
`GET /api/threads?status=working|routing|delivering` leaves out copies with `mirror`.

**Entry points (loopback only, like `DELETE /api/threads/:id`; no token or operator path).**
- `POST /api/threads/:id/abandon-copy` → `{ threadId, owner, at }`. Errors: `not_found`;
  `owned_here`; `not_open`; `host_online`; `owner_unknown`; `not_waiting`.
- `POST /api/mirrors/abandon { host, yes? }` → `{ host, threads, applied }`, dry run unless `yes`.
- CLI: `cafe thread <id> --abandon-copy`; `cafe threads --owned-by <host> --abandon-copies [--yes]`.
- `cafe host forget` prints the number of open copies the Host owned and the bulk command.
- `recover()` does not count set-aside copies in "skipped N open order(s) owned by another Host".
- doctor `mirrors` (warn): count of waiting copies, the oldest owner and how long, next command.
- `cafe thread <id> --rm` deletes a set-aside copy on a Root or a child (the `not_owner` refusal
  lets it through) with the same cleanup as `prune` (search index, artifacts rows/dir, sessions),
  and drops the mark; it still refuses a live open Thread.
- CLI lists and `cafe thread` show "waiting on <host> (last seen …)" / "set aside on <date>".
- Web (prototype `docs/prototypes/web-feed-filter-mirror-2026-12-01.html`): group "等待离线机器"
  below "进行中"; the Thread page shows the owner line and "搁置这份副本" with a confirm.
  A copy crossing the 24 h line without any event shows up on the next snapshot (reload/reconnect).

**Tests.** waiting only after the threshold, and not right after a daemon start; a target Host's
heartbeat does not keep a copy from waiting (owner offline); a Customer-only owner Host on a child
(online via the Root's list) never waits; a child whose Root is offline → unknown (no wait,
set-aside refused); set aside → listed as set_aside, excluded from recover's skipped count; owner
back online → live; refusals (owned here, online, unknown, not waiting, closed); a follow-up on a
set-aside copy is still `thread_busy`; bulk dry run vs `yes`; `--rm` on Root and child drops the
mark, `prune` drops it too; a remote request is refused; the live UI push carries `mirror`;
`?status=working` excludes copies; doctor text; forgotten Host → waiting at once, rejoining → live.
