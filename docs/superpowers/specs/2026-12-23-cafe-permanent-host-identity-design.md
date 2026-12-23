# Permanent Host identity: joining a network is only registration (#519)

Status: proposed in Round 181. Supersedes §1–§3 of [2026-12-22-cafe-recoverable-join-design.md](2026-12-22-cafe-recoverable-join-design.md) and its "old history stays local" outcome.

## 1. Problem and root cause

A machine that has run cafe on its own cannot join a network (`join_requires_local_transition`). The cause is that `cafe host invite` mints a *second* identity (Host ID and slug) for the joining machine, while every event the machine wrote is signed off with the identity it gave itself at first start (`eventHostId` + `host`). Any design that keeps the second identity has to migrate, archive, fence or hide the first one.

A standalone machine that becomes a hub keeps its identity and history and needs no migration. Joining should work the same way.

## 2. Rule

**A Home owns its identity (Host ID, private key, slug) from its first TLS start, and it does not change afterwards. An invitation is permission to register that identity with a hub; it does not carry an identity.**

Consequences: no database cutover, archive, writer fence, second namespace or schema change. After joining, the existing log shipping sends the Home's earlier rows as if the machine had been offline until now. Earlier conversations therefore become visible on the hub; there is no switch for this, `cafe connect` says how many, and the guides say it before the command.

The one exception: a Home whose store has **no events** has nothing that refers to its identity, so the hub may give it another ID or slug (§4). This is how a reinstalled machine takes back its old place.

Measured on a prototype (30 and 400 earlier Threads, real daemons, no product change): same ID+key+slug → all earlier Threads on the hub (400 Threads / 2,400 events in 0.32 s), same event IDs, 0 rejections, follow-ups in both directions work. Changing only the slug → 0 arrive, all rejected `bad_identity`. Events of a former plaintext Home carry no `eventHostId`, so they stay local and new work is fine.

## 3. Wire

`POST /api/host/invites` `{ name?, replaceHost? }` → `{ inviteCode, expiresAt, name?, replaceHost?, command, otherAddresses }`. `hostId`/`host` are gone, since they are not known yet. `POST /api/host/join-command` drops `inviteHost` in the same way.

`POST /api/tls/leaf` (redemption) gains `hostId`, `host`, `settled: boolean` and `signature`.
- `settled` is true when the store has at least one event. The hub must then register exactly `hostId` + `host` or refuse.
- `signature` is `signHostRenewal(privateKey, hostId, inviteCode)`: the same function as a renewal, with the invitation as the nonce. It proves the key belongs to the caller and binds the claimed ID to it.
- The reply is unchanged (`cert, hostId, host, caFingerprint, retry`).

No protocol bump: nothing an established connection carries changes. Mixed pairs fail closed: an old CLI at a new hub gets `bad_request` ("update cafe on this machine"); a new CLI at an old hub sees a Host ID other than the one it must keep and saves nothing.

## 4. Redemption at the hub

One transaction (`HostDirectory.enroll`). `X` = the invitation's `replaceHost`, `H`/`h` = proposed ID/slug, `K` = key.

1. Consumed invitation: same `K`, `requestId` and SANs → the same certificate (`retry`), unless the Host was removed since (`host_revoked`) or re-keyed (`credential_superseded`). Otherwise refused. As today.
2. `replaceHost` X with an identity (ID `Hx`):
   - `H = Hx`: re-register, revision + 1, any `K`; X must be offline.
   - `H ≠ Hx`, not settled: the machine takes over `Hx` and slug X with key `K`. This is today's behaviour for a reinstalled machine.
   - `H ≠ Hx`, settled: refuse `host_identity_in_use`. Next step: use an ordinary `cafe host invite`; or, to come back as X, join from an empty `CAFE_HOME`.
   X known only by slug (plaintext era): the machine registers `H` under X if it is not settled or `h = X`; otherwise the same refusal.
3. Ordinary invitation, `H` already known:
   - same `K`: (re)issue; if it was removed, this invitation lets it back in (revision + 1). An invitation is a fresh decision by the hub's operator, and today a removed machine can already join with one, only under a new name.
   - other `K`: refuse `host_key_changed`. Next: `cafe host invite --replace <slug>`.
4. Ordinary invitation, `H` unknown: insert (`H`, slug). Slug = `h` when free. Taken: not settled → first free of `h-2`, `h-3`, …; settled → refuse `host_name_taken`, naming the slug and the way out (join from an empty `CAFE_HOME`; the present Home keeps working on its own). "Taken" uses the same label check as a rename (`assertHostNameFree`): a slug, display name or alias of another Host.

`--name` on an invitation becomes the machine's **display name** through the existing `hostNames` path (`renameHost`), for every machine. Checked for conflicts when the invitation is made; if someone took it meanwhile, the machine joins without it. `agent@<display name>` already resolves. Without `--name` the machine shows under its own slug (its hostname) instead of `host-1a2b3c4d`.

`host_invites.host_id` (NOT NULL, never queried) holds `''` for an ordinary invitation. `invite_redemptions.host_id` holds the registered ID.

## 5. `cafe connect`

1. The Home's identity, by the same precedence startup uses: enrolled → the leaf's ID; otherwise the stored ID for its slug, then the leaf's, then a new ULID. Key: the leaf's, else a new one. One helper serves both `connect` and `startOwnedDaemon`.
2. The pending file `tls/enroll-<digest>.json` (0600) keeps the request for an exact retry, now with `hostId` and `host`. If the Home has since gained another identity (started on its own after a failed attempt), the file is rebuilt; an invitation already consumed by the first attempt is then refused by the hub, and a new one is needed.
3. `settled` is read from the store read-only (`SELECT 1 FROM events LIMIT 1`; no database → false). No writer lease and no stop: joining no longer replaces anything a running daemon depends on.
4. Verify the reply as today, plus: settled ⇒ the returned ID and slug equal the proposed ones.
5. Under the config lock: compare the Root binding as today; publish leaf, CA and config. If the Home has its own CA key, the old pair is first renamed to `tls/ca-before-join.{crt,key}`; leaving `ca.key` beside the hub's `ca.crt` would make a mismatched signing pair.
6. If this Home's daemon is running, restart it (`restartDaemon`, as `becomeRoot` does) and wait up to 10 s for the hub link. If it is not running, `next: cafe daemon start`, as today (a machine that was never started is not started behind the person's back). If the restart fails, the join is saved and the error says so with `next: cafe daemon restart`.
7. Output: joined name; when settled, "N earlier conversations on this machine will also show on the hub" (Threads with an event of this ID); link state. JSON: `restarted`, `connected`, `earlierConversations`, `restartRequired` = not restarted.

`requireFreshJoinHome`, `firstJoinLease`, `hasPreEnrollmentHistory` and `join_requires_local_transition` are deleted.

## 6. Startup

- `loadConfig(persist)` writes `host` when `config.yml` lacks it. Today it is recomputed from the OS hostname on every start if the file was created by `config set` first; a changed hostname would then change the slug.
- A non-Root daemon recording its identity removes another ID stored for its own slug (an unsettled Home that was given an ID; Homes damaged by the earlier join, which today fail on `UNIQUE(host)`). A Root never does: the table is its member directory.

## 7. Not changed

Renewal, revocation, bindings, log shipping, ingress checks, plaintext networks, `connect` without an invitation, moving an enrolled machine to another hub (still refused), schema 14, protocol 10. Two settled machines with the same slug cannot be in one network: the slug is part of every stored event and address (ADR-0007). Accepting two needs slug-free addresses, which is not justified by this case.

## 8. Acceptance

Real daemons and CLI processes in disposable Homes unless noted:
1. Standalone TLS Home with finished conversations and an attachment, daemon running: one `connect`, no manual stop. Same ID/slug; every earlier Thread on the hub with the same event IDs; attachment downloads from the hub; follow-up on an earlier Thread works; 0 rejections; a third member also works with it.
2. Started but unused Home; never-started Home; former plaintext Home (old rows stay local, new work syncs).
3. Slug taken: unused → suffix; settled → refused, config, credentials and hub unchanged.
4. `--name` → display name, address by display name routes.
5. Lost reply → exact retry gives one identity; crash before publishing → retry completes; replay after a renewal changes nothing.
6. Removed machine: used code refused; `--replace` and an ordinary new invitation both let it back with the same ID.
7. Reinstalled machine (`--replace`, new Home, unused) gets the old ID; settled → refused.
8. Changed key with an ordinary invitation → refused with `--replace`; wrong signature → refused.
9. The hub is offline after saving: `connect` reports "saved, not connected yet"; it connects by itself later.
10. Packed two-Home check in `test:release`.
