# v4-20 — A mirror whose owning Host is gone (#154 step 2)

Status: draft for the owner (2026-12-01, round 45). Not implemented. Step 1 (round 44) made
`cafe cancel` on a mirror say `owned_elsewhere` and name the owner Host.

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
