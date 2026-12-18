# Removing a machine revokes it (TLS networks)

Status: rev.3 (spec review §6, code review §7), Round 154; implemented. User decision (2026-12-18): "移除即吊销" — on a TLS network, removing a
machine also revokes its certificate binding; no separate switch.

## 1. Why

"TLS phase 2 (mutual TLS)" in the backlog was already built in the 2026-11-27 authorization batch:
a Host link presents an enrolled client certificate, and both sides check its Host ID, the Root's
binding (`state: "enrolled"`), and the SPKI fingerprint (`daemon.ts` `accept`, `linkOptions`,
`verifyHostHello`). What is missing is the one thing per-Host credentials were wanted for.

v4-8 made "remove a machine" (`forgetHost`) deliberately *not a ban*, because there was no per-Host
credential to revoke: a removed machine with the network token reconnects and reappears. The UI and
CLI tell the person that the only way to keep it out is to change the network token, which makes
every other machine reconnect with the new one. On a TLS network the per-Host credential now exists
and the protocol already has `HostIdentity.state: "revoked"`, but nothing ever sets it.

## 2. Goals / non-goals / anti-goals

Goals:
1. On a TLS network, `forgetHost` on the Root marks the machine's binding `revoked`, durably, in
   the same synchronous step that forgets it.
2. A revoked machine cannot connect (uplink to the Root, direct link to any other Home that has
   heard of the revocation), cannot accept links from other Homes, and cannot renew its leaf.
3. Live links to it close on every Home that hears of the revocation.
4. It can come back only through a new invitation: `cafe host invite --replace <host>` on the
   Root, then `cafe connect --invite` on the machine (the existing re-key path).
5. The refusal tells the person on the removed machine what happened and what to run.

Non-goals: plaintext networks (no per-Host credential; behaviour unchanged, including the
"change the token" advice); a revocation list inside the CA or short-lived leaves (the binding check
on every link is already the authority); a separate "revoke" action (user decision).

Anti-goals: a removed machine that silently reappears on a TLS network; a revocation that is lost
on a Root restart; making every other machine reconnect.

## 3. Design

### 3.1 Root: forget revokes

In `forgetHost`, after the online checks (still no `await` from there on), when
`store.hosts.getHostIdentityByHost(host)` is an enrolled binding:

- write `{ ...identity, state: "revoked" }` with `putHostIdentity` inside `store.transaction`.
  `hostId`, `keyFingerprint` and `revision` are kept: the re-key invitation pins the revision and
  fingerprint it replaces (`createHostInvite` with `replaceHost`).
- close every `hostLinks` peer whose `hostIdentity.hostId` is that Host ID (the uplink child is
  already closed by `forgetHost`; a direct link to the Root is not, today).
- send `host/bindings` (the full list, as enrollment does) to every enrolled child. Children run
  `installRootBindings`, which already closes their links whose binding is no longer enrolled.
- the result gains `revoked: true`.

Plaintext networks have no binding: nothing changes there.

### 3.2 Enforcement (already in place, now reachable)

| Path | Check today | Effect for a revoked binding |
| --- | --- | --- |
| inbound Host link (`accept`) | `binding.state === "enrolled"` | refused; new code `host_revoked` with the fix |
| outbound link (`linkOptions` check) | binding enrolled | refused |
| uplink hello on a child | Root's own binding enrolled | n/a (the Root is never revoked) |
| renewal (`issueHostChallenge`, `renewHostLeaf`) | identity enrolled | refused; code `host_revoked` |
| children's live links (`installRootBindings`) | close if not enrolled | closed |

`accept` distinguishes a revoked binding from an unknown or mismatched one so the removed machine's
log says: "this machine was removed from the network by the hub; to bring it back, run `cafe host
invite --replace <host>` on the hub and `cafe connect --invite <code>` here". The child already
logs `root handshake failed: <message>` and backs off to `reconnectMaxMs`.

### 3.3 Coming back

`createHostInvite({ replaceHost })` already accepts a Host with an identity and no daemon record
(`forgetHost` removed the record), pins `expectedHostRevision`/`expectedKeyFingerprint`, and
`enroll` writes the next revision as `enrolled`. A revoked binding meets those preconditions
unchanged. The plain `--name` path refuses a taken name; for a revoked one the message names
`--replace`.

### 3.4 What people see

- Web Network page, remove dialog: for a machine with a Host ID (TLS), the explanation says its
  certificate stops working at once and that it needs a new invitation to rejoin; the plaintext
  text (with the token advice) stays for machines without one. zh and en.
- CLI `cafe host forget`: same split, driven by `revoked` in the result.
- Docs: the network guide (en/zh) and handoff §4's v4-8 decision ("Forgetting a Host is not a
  ban") updated: on TLS networks it now is.

## 4. Residual risk

A child that was offline when the Root revoked, and that later only reaches the removed machine
directly while the Root is offline (ADR-0004 direct links), still holds its persisted
`rootHostBindings` and accepts the link until it next reaches the Root. Closing that gap needs
signed, gossiped revocations; not worth it for a small trusted network, and the window ends at the
next Root connection.

Also (review): a child restarted while the Root is down loads its cached `rootHostBindings`; the
same window applies, and ends at its next Root connection.

## 5. Tests

TLS network (Root + two enrolled children, `tests/tls-helpers.ts`):
1. Stop child A, forget it: the binding reads `revoked` on the Root (and after a Root restart);
   result has `revoked: true`; child B's `rootBindings` show it revoked.
2. Restart child A with its old home: its uplink is refused with `host_revoked`; it does not
   reappear in the Root's daemons or registry.
3. A live direct link B↔A (or any hostLink with A's Host ID) is closed when B receives the bindings.
4. Renewal challenge for A is refused with `host_revoked`.
5. `cafe host invite --replace A` + enrollment with a new key: A connects again, `enrolled`, revision
   above the revoked one.
7. An invitation for A issued before the forget is refused after it (§6.1); the original invitation
   replayed is refused (§6.5).
8. A binding left without a daemon record (an older forget) is revoked by forgetting its slug (§6.2).
6. Plaintext network: forget behaves as before (existing `tests/forget-host.test.ts`).

Negative control: with the revoke write removed, test 2 fails (A reconnects).

## 6. Review corrections (rev.2)

Independent review: no CRITICAL; four IMPORTANT, all adopted; two MINOR adopted, two deferred.

1. **An earlier `--replace` invitation would undo the revocation** (IMPORTANT). Keeping the revision
   let an invitation issued before the forget, or one being redeemed while it ran (`redeemHostInvite`
   awaits the signing), re-enroll the machine. Revoking now writes `revision + 1`: such an invitation
   no longer matches (`enroll` checks the revision), and `createHostInvite --replace` reads the
   current revision, so the way back still works. §3.1's "revision kept" is replaced by this.
2. **Machines forgotten before this release keep an enrolled binding** (IMPORTANT). `resolveHostId`
   only knows daemon records and config, both deleted by a forget. On the Root, `forgetHost` falls
   back to the binding's slug, so `cafe host forget <host>` revokes such a machine.
3. **Write order** (IMPORTANT). The revocation is written first, right after the online checks, so
   a failed write leaves the forget undone instead of half-done.
4. **The reason must survive a startup renewal** (IMPORTANT). A removed machine whose leaf needs
   renewal at start falls back to waiting (`pendingRoot.reason` → `tlsWaiting`). The Root's
   challenge and renewal now refuse with `host_revoked` and the explanation, which that path
   already carries through as the reason.
5. Replaying the original invitation (the `consumed` branch) is refused with `host_revoked` instead
   of returning the old certificate (MINOR, adopted).
6. `host_revoked` maps to HTTP 403.
7. Deferred (MINOR): listing removed machines with an "invite back" action; pausing reconnects after
   `host_revoked` (the existing backoff caps retries at `reconnectMaxMs`). The CLI and Web messages
   name the exact `--replace` command, so the slug is not lost at the moment of removal.
8. Not adopted: the review reported `declaredParentHost` looking a slug up as a Host ID. Checked:
   `parentHost` is written from `orderCreatorHost` (`eventHostId ?? host`), so on TLS it is a Host
   ID and `getHostIdentity` is the right lookup; on plaintext `daemonRecords.has` matches the name.

## 7. Code review corrections (rev.3)

No CRITICAL. One IMPORTANT, a correction of scope rather than code:

1. **Revocation stops the daemon, not the token.** The TLS listener admits Web, API and Agent clients
   without a certificate, on the shared network token (`rejectUnauthorized: false`; `accept` checks
   bindings only for Host links). A removed machine that keeps `config.token` can still use the
   hub's Web and API. Goal 2 is met for what the binding governs (links, relaying, renewal, invites);
   the CLI and Web texts now say exactly that and keep the "change the token" advice for the rest.
   Closing it needs a per-device credential for remote API access, which changes how browsers and
   phones get in: left to the user (handoff).

MINOR, all fixed:
2. `enrolled` no longer travels to children: `daemons()` is unchanged, and `daemonsForPeople()`
   (API, snapshot, Web push) adds the flag.
3. Routing calls `daemons()` per address; it reads no bindings now (only `daemonsForPeople`, and only
   on a TLS Root).
4. A removal during `renewHostLeaf`'s signing reports `host_revoked`, not `credential_superseded`.
5. Revocation and `revoked: true` only on a TLS network (`tlsContext.network`).
6. Tests: the stale-invitation refusal asserts its reason; every daemon is in `cleanup`; the Root
   restart test also restarts the removed machine and sees it refused. A test for a live direct
   link closing is not added: forgetting requires the machine to be offline, and the closing on a
   binding change (`installRootBindings`) is existing, separately exercised code.
