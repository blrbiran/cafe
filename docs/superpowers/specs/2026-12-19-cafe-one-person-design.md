# Cafe: one person across CLI, Web and devices — design (rev.3)

Date 2026-12-19 · Round 158 (rev.2), Round 159 (rev.3: §4.6, #431) · follows #397 inbox (`2026-12-19-cafe-inbox-design.md`).

## 1. Why

Each human client carries its own owner credential: the CLI reads `~/.cafe/order-owner.key`; every
browser makes a random key in its `localStorage` (`packages/web/src/api.ts` `orderOwnerKey()`), so
a phone is yet another owner. Every "is this yours" decision compares the caller's digest with the
one stored for the Order (`ownsCancellation`, `ownsHumanOrder`, `clarificationOwner`,
`orderOwnerSql`). So one person is several owners:

- The Web shows **Answer**, **Cancel** and **Stop the whole task** on every conversation
  (`Conversation.tsx` `Clarification`, `stop`, `stopWholeTask`). On a conversation started from the
  CLI, from another browser or phone, or replicated from another Home onto a Root, each one fails
  with a raw `not_owner` / `not_order_owner` message after the person has typed an answer.
- The reverse holds: `cafe inbox` does not list what the Web started, and `cafe answer`/`cancel`/
  `stop` refuse it.
- The list badge "需要你的答复 / Waiting for your answer" (`openQuestions`) is computed without a
  caller (`answerableQuestion(child)` with no digest), so it means "someone on this Home can
  answer", not "you can".

The README tells people to start in the CLI and continue in the Web; the network guide tells them
to open the Web from a phone. Both supported paths hit this.

## 2. Goals, non-goals, anti-goals

Goals
1. The Web never offers an action its viewer will be refused. The daemon says what the viewer may
   do; the Web only renders it (one predicate per action, shared with the action itself).
2. One person on a Home is one owner: the CLI and every browser or phone that person links act on
   the same Orders, answer the same questions, and see the same inbox.
3. The Web gets the "mine" view: questions waiting for this person at the top of the feed, and a
   "Mine" filter listing the conversations this person started.
4. (rev.3, §4.6) The person controls this Home's work: from the CLI or any linked device they can
   cancel, stop or answer for anything that started on this Home, whoever's client started it.

Non-goals
- A multi-person account system, roles, or a device management UI beyond "unlink this browser".
- Changing what an agent or an MCP client may do. MCP clients share their own persistent key
  (`~/.cafe/mcp-owner.key`, `mcpOwnerKey()`), separate from the CLI's; they stay a separate
  Customer (#244) and are never linked to the person. (MCP also holds the CLI key, only to report on
  the person's Orders, #197; unchanged.)
- Any protocol, event or replication change.

Anti-goals (failure even if it "works")
- Trusting loopback as "the person". The browser is itself a loopback client: any web page the
  person visits can make it send requests to `127.0.0.1:4777` (and DNS rebinding widens that), and
  other local OS users reach loopback too. Being the person must need something only the person
  holds.
- Copying the CLI key into browsers or links: a long-lived secret in clipboard, chat and browser
  history, no per-device unlink, and a browser that switches keys loses its own earlier Orders.
- Rewriting stored owner digests or event actors. Replication validates a clarification answer's
  actor against its parent Order's actor (`missingClarificationEvidence`), so the recorded
  principal of an old Order must stay what it was.

## 3. Approaches considered

A. **Honest Web only.** Return per-viewer permissions; hide or explain actions. Small, but the CLI
   and the Web still cannot act on each other's work, which is the problem itself. Kept as step 1.

B. **Link devices to the person, compare people (chosen).** `cafe web` mints a one-use code with
   the CLI credential; the browser redeems it with its own key; the daemon records
   `browser digest → person digest`. Every owner comparison becomes "same person". Old Orders keep
   their stored digest and actor; they resolve to the person through the link.

C. **Share the CLI key** (`#owner=<key>` in a link). No daemon change, but see the anti-goals.

D. **A device registry with accounts.** Per-device naming, listing and revocation. No present need.

## 4. Design

### 4.1 Same person: one rule

Links are kept in a new state map `owner_links` (one more `STATE_MAPS` entry: key = a linked
device's owner-key digest, value = `{ person, linkedAt }`). Like `task_stops`, the table is created
in the writing transaction (`CREATE TABLE IF NOT EXISTS`) and reads tolerate its absence: the schema
ladder ends at 12 and existing Homes never run `stateSchema()` again for a new entry. No writer
floor: an older release ignores the table, so links go dormant on a rollback (devices act as
themselves again), which is safe.

`OwnerLinks` (store module) loads the map into memory at open (a handful of rows per Home):

- `person(digest)`: `links.get(digest)?.person ?? digest` — the canonical person.
- `digestsOf(person)`: `{person} ∪ {d : links.get(d).person === person}`.
- `link(device, person)`, `unlink(device)`, `unlinkAll(person)`.

Only a credential proven to be the person at this Home can mint a code (4.2), and a link always
stores `person(minter)`, so links are one level and `person()` never follows a chain.

The single owner rule in the daemon:

```ts
private ownerMatches(storedDigest: string | undefined, ownerKey?: string): boolean
  // stored && key parses && person(stored) === person(digest(key))
```

Every comparison site uses it (complete list, confirmed by the review's grep):

1. `ownsCancellation(order, key)` — replace; and, inside `controls()` (§4.6), cancel (`cancel`),
   stop (`stopTask`), cancel advice (`observeCancelLinkedWork` callback) and `viewer`.
2. `ownsHumanOrder(order, key)` — through `canLinkAsHuman` (linked Notice/child as a human,
   `linkedNoticeRetry`) and owner reports (`reportAsOwner`). The retry advice text that says "if the
   CLI uses a different credential" now says "from a client of the same person (run `cafe web` to
   link a browser)".
3. `clarificationOwner(meta, only)` — `only` is the caller's person; the filter becomes
   `person(stored) === only`.
4. `answerClarification` — the "not owner" check and the "former owner of a deleted parent" check.
5. `inbox()` / `ThreadRows.ownedBy()` — `orderOwnerSql(...) = ?` becomes
   `orderOwnerSql(...) IN (…digestsOf(person))` (JSON-quoted as `kv` stores them). No per-row
   subquery and no SQL dependency on the new table.

The Root-side `humanOwnerLink` in `linkedParent` uses `parentOwnerVerified`, not digests, and is
unaffected.

What does **not** change:
- Stored `human-owner:` / `cancel-owner:` values: a new Order stores the asking device's own digest.
- Event actors. A clarification answer's actor is derived from the stored parent owner digest
  (`answerClarification`), so it equals the parent's actor whichever device answers, and the
  replicated check in `missingClarificationEvidence` is untouched. (Audit note: an answer typed in a
  linked browser is recorded as the parent's principal.) Cancel, stop and replacement actors stay
  the caller's own principal; nothing replicated compares them with the creator.

### 4.2 Linking a device

Threat model (review C1): a code must only come from the person, and a browser must never be linked
without its user's click. The daemon already rejects foreign `Host` and cross-site `Origin`
(`api/http.ts` `hostAllowed`, `originAllowed`); pairing must not reopen that door through a link that
the Web would redeem by itself.

Daemon:

- `POST /api/owner/pair-codes` — loopback only; needs the **local operator credential**
  (`x-cafe-operator-key`, `verifyOperatorCredential`) **and** `x-cafe-order-owner` (the CLI key).
  The owner digest presented becomes the person (`person(minter)`). Mints 128 random bits as 26
  base32 chars, valid 5 minutes, one use, kept in memory as `digest(code) → { person, expiresAt }`;
  at most 16 live codes (the oldest is dropped; only the operator can mint, so this cannot be used to
  evict someone else's code). A restart forgets codes (run `cafe web` again). Returns
  `{ code, expiresAt }`.
- `POST /api/owner/pair` — loopback or HTTPS; needs `x-cafe-order-owner` (the browser's key); body
  `{ code }`. Unknown/expired/used → `400 pair_code_invalid` ("this link has expired or was already
  used; run `cafe web` again"). The browser's digest equals the person → success, no row. The
  browser is already linked to a **different** person → `409 conflict` ("this browser is linked to
  someone else here; unlink it in Settings first"); never replaced silently. The browser's digest is
  itself a person with devices → `409 conflict`. Otherwise store the link. Returns `{ linked: true }`.
- `DELETE /api/owner/pair` — loopback or HTTPS; the browser's key; removes its own link.
- `POST /api/owner/unlink-all` — loopback; operator credential and the CLI key; removes every
  device linked to that person; returns `{ removed: n }` (a lost phone, review I1).
- `GET /api/owner` — loopback or HTTPS; the key; returns `{ linked: boolean }`.

CLI `cafe web [--print] [--link] [--unlink-all]`:
- Mints a code (operator + CLI key) and opens `http://127.0.0.1:<port>/#pair=<code>` with the system
  opener (`open` / `xdg-open` / `start`); `--print`, or no opener, prints the URL.
- `--link` prints `https://<first /api/settings web.https>/#token=<token>&pair=<code>`, says it works
  once within 5 minutes, and refuses without an encrypted address (owner credentials never travel
  over plain HTTP), naming the network guide.
- `--unlink-all` calls `unlink-all` and prints how many devices were removed.

Web:
- The boot hash parser takes `pair=` alone or with `token=` (`#pair=…`, `#token=…&pair=…`,
  `#/path?pair=…`), removes it from the address bar, and keeps the code in memory only.
- It then shows a confirm card, never redeeming by itself: "把这个浏览器关联到 <host> 上的 cafe 用户？
  关联后，你在终端和这里发起的对话、要回答的问题都算你的。[关联] [不关联]" (en equivalent). On
  [关联] it calls `POST /api/owner/pair`; on success a short notice; on error the message.
- Linking is per address (browser storage is per origin): `127.0.0.1`, `localhost` and the HTTPS
  address each have their own key. Settings shows "这个地址上的浏览器 / This browser at this address:
  已关联 / 未关联", the `cafe web` hint when not linked, and [取消关联] when linked.

### 4.3 What the viewer may do (step 1)

Two per-viewer facts, each computed with the same predicate the action authorizes with, each on a
read the Web already repeats when the fact can change (review C2):

1. `GET /api/threads/:id` with `x-cafe-order-owner` (only when the transport allows it, and only for
   the open conversation) adds `viewer: { cancel: boolean; stop: boolean }`:
   - `cancel`: `ownsCancellation(meta's current Order)`;
   - `stop`: the task root resolves on this Host and `ownsCancellation(root)` — the root resolution
     is extracted from `stopTask` into one helper used by both.
   Computed locally, never forwarded to the Root (the key never leaves this Home). The Web reads it
   at `openThread` and whenever it re-reads the open conversation (`scheduleTaskStatusRefresh` after
   `order.created`/`order.replaced`, which is when the current Order changes): for the open
   conversation that refresh sends the key and keeps `viewer`; for feed rows it sends no key.
2. `GET /api/threads?parent=<id>&view=1` (the linked-children list the conversation re-reads on every
   child event) with the key adds `answerable: string[]`: the child Thread IDs on this page whose
   question `answerableQuestion(child, person)` accepts. Only children with an awaiting
   clarification are checked, so others cost nothing.

Without a key (remote plain HTTP, or an old daemon) both are absent and the Web offers no Answer,
Cancel or Stop; on remote plain HTTP it shows one line pointing to the encrypted address.

Web rendering:
- Answer form only for children in `answerable`; Cancel only when `viewer.cancel`; Stop only when
  `viewer.stop` (plus today's state conditions).
- Otherwise one muted line with the reason and the next step (rev.3: three reasons, §4.6):
  - no key (remote plain HTTP) → open the encrypted address;
  - the conversation (or its task) began on another Home → "这条对话属于 <host>，请在那台机器上操作";
  - this browser is not linked → "运行 `cafe web` 关联本浏览器后，就能在这里取消和停止本机的任务"
    (true for every conversation that began here, §4.6).
  A linked browser on a conversation that began here is never refused Cancel/Stop, so it needs no
  line; a question it cannot answer already reads "等人答复" with the asker's name.
- "需要你的答复 / Waiting for your answer" appears only where it is true for this viewer: the
  Clarification card status (answerable), the conversation's turn outcome, and the feed badge
  (the thread is the parent of a question in this viewer's inbox, 4.4). Everywhere else the same
  state reads "等人答复 / Waiting for a person's answer".

### 4.4 The Web "mine" view (step 1)

Its own page, not a Feed filter (Feed filters work over the channel-scoped loaded window, and live
updates drop other channels' rows; review I3):

- Route `#/mine`, nav item "我的 / Mine" with a count = questions waiting for this viewer.
- Data: `GET /api/inbox?limit=30` with this browser's key, read at start and again, debounced 1 s,
  after any `thread/event` that can change it (an `order.created`, `order.closed`,
  `order.cancelled`, or any event on a Thread with a `parentThreadId`), and on reconnect. No key
  (remote plain HTTP) → the page says it needs the encrypted address.
- Page: "等你回答 (n)" — question first line, asker, conversation title, link to the conversation
  (where the form is); `questionsOmitted` → "还有 n 个更早的问题"; then "我发起的对话" — inbox
  `threads` with status and channel, "加载更多" via `nextCursor`, and `partial` → "只查了最近一部分，
  继续查找".
- Feed: when n > 0, one line above the list: "有 n 个问题等你回答 →" linking to `#/mine`.

### 4.5 Network page (small)

`RemovedHosts` remembers a `tls_required`/`not_root` refusal for the page's lifetime instead of
asking again on every roster change. (Skipping by transport, as the review suggested, is not enough:
a plain-HTTP Root refuses on loopback too, because the Root has no TLS, not because of the
transport.)

### 4.6 The person controls this Home's work (rev.3, #431)

Why. rev.2 kept "only the owner credential may cancel or stop". On a Home that is one person, the
other credentials are that person's own tools: the MCP key (`mcp-owner.key`, used by their coding
agent), a browser or phone not yet linked, an agent that shells `cafe ask`. The person could still
stop all of it, but only from a terminal with `cafe cancel --operator`; the Web had to explain a
dead end ("only it can stop"), and guessed the kind of client from `from.id` — wrongly, since every
HTTP caller (CLI, Web, MCP) gets a `cli:` ID (#431: a linked browser was told "an agent or MCP
started this"; an unlinked one was told to link, which then did not help).

Rule. One predicate for cancel and stop:

```ts
private controls(order: Order, ownerKey?: string): boolean
  // ownsCancellation(order, key)                      — its own requester (any credential), or
  // || (order.from.host === this.host                 — work that began on this Home, and
  //     && homePerson() && ownerPerson(key) === person(homePerson()))  — the caller is the person
```

- `homePerson()` is the digest of this Home's CLI owner key, `<home>/order-owner.key`: the key the
  CLI creates (`orderOwnerKey()`), the one `cafe web` mints pair codes with. The daemon reads it
  lazily with `lstat` + read: only a regular file with no group/other bits and 64 hex chars counts
  (the same check as the CLI); a missing or bad file means no person yet (only owners act, as
  rev.2). The digest is cached against the file's (ino, size, mtime), so a recreated key takes
  effect without a restart; one `lstat` per check.
- `isHomePerson(person)`: `person(homePerson()) === person` — the CLI key itself and every device
  linked to it (`owner_links`). A device linked to some other key is not the person here.
- **One person per Home by construction (review I1).** `mintPairCode` accepts only a key whose person
  is the Home person (`not_owner` otherwise), so every new link points at it. `GET /api/owner` reads
  `linked` only for a link to the Home person; a link to another key (minted before rev.3, or to a
  CLI key since replaced) reads as not linked, so the Web offers linking, and redeeming the Home's
  code replaces such a stale link (a link to the current Home person is still never replaced).
- `controls()` (with `!peer`, review M1) is used by `cancel` (owner branch and the stale-order advice
  callback), `stopTask` (human branch) and `viewerOf` (`cancel`, `stop`).
- **Answering (review I2).** An MCP client asks with its own key and `origin: "agent"` but has no
  answer tool, so a member's question on its work could be answered by nobody. The person may
  therefore answer every local question: `clarificationOwner(meta, only)` also accepts
  `isHomePerson(only)` (so `answerableQuestion`, `answerableChildren` and the inbox's questions list
  it for the person), and `answerClarification` accepts `ownerMatches(...) || isHomePerson(...)`. The
  answer's actor is still the parent owner's (§4.1), so the replicated check is unchanged.
- **Not** widened: replace (`ask --thread` replacing an open Order continues someone's conversation
  as them), owner reports, linked Notices, and the inbox's "your conversations" (what this person
  started); those stay on `ownerMatches`, which remains the only owner comparison.
- Records (review I3): a cancel/stop by the person records the caller's own human principal, as
  rev.2 does for owners. When the person is not the requester, the event's `by` is "the person at
  <host>" (not the requester's address), and `stopTask.requestedBy` is `"person"` (so a stop replayed
  after a restart says the same). Stored owner digests do not change. Replicated checks never compare
  cancel/stop actors or `by` with the creator (§4.1), and a forwarded stop carries `host:<origin>`.
- MCP keeps its own key for ask/cancel (review M3); it holds the CLI key only to report (#197).
  Unifying the two would make every MCP client the person.
- **Superseded in Round 160** ([one Customer entry](2026-12-19-cafe-one-customer-entry-design.md)): `cafe mcp`
  is retired; agents run the CLI and so ask with the CLI key. The protection this bullet wanted now
  comes from Codex's rule leaving `answer`/`cancel`/`stop` behind the person's approval.
- Scope: only work that began on this Home (`from.host === this.host`; for stop, the task root, as
  `stopRoot()` already requires). Work from other Homes still reads "belongs to <host>".

Security trade-off (owner decision, Round 159). A linked device — including a remote phone over
HTTPS — can now cancel or stop any work that began on this Home, which before needed the local
operator credential. Accepted because linking already needs the operator credential plus the CLI key
and a click (§4.2), the power is limited to cancel/stop (no override, settings or keys), and
`cafe web --unlink-all` revokes it. Agents that shell the CLI already hold the CLI key and can read
the operator key, so their reach does not grow; they only lose the `not_order_owner` guard against
a mistyped ID on someone else's work, which `--operator` never had either.

Web. `viewerReason` loses `other` and the `from.id` guess: `https` (no key) → `elsewhere`
(conversation or task root on another Host) → `link` (browser not linked) → none.

Acceptance.
1. Daemon: the Home CLI key cancels and stops an MCP-key Order and an agent-created Order on this
   Home, and answers a member's question on an MCP Order (listed in its inbox); a linked browser does
   the same; after unlink it is refused. The cancelled work reads "by the person at <host>".
2. Reverse: the MCP key and an unlinked browser still cannot cancel/stop/answer for the person's
   Orders or each other's; a device linked to a different key is not the person and reads as not
   linked; only the Home key mints codes, and its code replaces such a stale link; without
   `order-owner.key` only owners act; a bad-mode key file is ignored; a recreated key counts at once.
3. Replace is unchanged: the person cannot replace an MCP Order.
4. `viewer` agrees with the actions (cancel/stop true for the person on local work, false on work
   from another Home with `stopHost`).
5. Web: three reasons, zh and en; linked browser on local work shows no line.
6. No protocol, event, schema or replication change.

## 5. Steps and acceptance

Step 1 (honest Web + mine view; no new table):
1. `viewer` on thread detail and `answerable` on the children list per 4.3; daemon tests: owner,
   non-owner, no key, remote plain HTTP ignores the key, stop root on another Host → `stop:false`,
   another person's question absent from `answerable`, a follow-up from another client flips
   `cancel`.
2. Web hides refused actions and shows the reason lines; "your" wording only when true; Web tests.
3. Mine page, nav count and feed line; Web tests with a stubbed inbox (questions, omitted, paging,
   partial, no key).
4. Network refusal remembered; Web test counts requests.

Step 2 (one person):
1. `owner_links` state map created on write, read tolerant; `OwnerLinks`; the five sites through
   `ownerMatches`/`digestsOf`; per site: a linked browser succeeds, an unlinked one is refused, and
   unlinking refuses again (reverse check).
2. Pair endpoints: operator + CLI key required to mint; one use; expiry; cap; `conflict` for a
   different person and for linking a person away; unlink; unlink-all; transports.
3. `cafe web`, `--print`, `--link` (refuses without HTTPS), `--unlink-all`; command tree snapshot.
4. Web: hash parsing (`pair` alone, with `token`, under a path); confirm card (no request before the
   click); Settings row; notice.
5. Replication: an answer from a linked browser to a CLI-started Order's question is accepted by the
   Root's `missingClarificationEvidence` (actor = parent actor).
6. Old Home: a DB without `state_owner_links` starts, reads no links, and creates the table on the
   first link.

Docs: README (`cafe web` replaces the bare address), network guide (phone: `cafe web --link`;
lost phone: `cafe web --unlink-all`), GLOSSARY, zh and en.

## 6. Performance

- `person()` / `digestsOf()`: in-memory map reads.
- Inbox walk: one indexed `kv` read per row as before; `IN (…)` over 1–3 values.
- `controls()`: one `lstat` of `order-owner.key` per check (read again only when it changed) plus
  in-memory `person()` reads; called only by cancel, stop and the detail `viewer`.
- `viewer`: computed only on the detail route and only with a key; `stop` may read the journal once
  for the task root (`findParentOrder`), as `stopTask` does. `answerable`: one `answerableQuestion`
  (a journal delivery lookup) per awaiting child on the page, usually zero or one.
- Web: one `/api/inbox` read at start, then debounced reads after relevant events.

## 7. Left to the builder

Exact i18n wording within the meanings above; the Settings row's placement; opener detection; the
store's inbox refresh keying.

## 8. Review record

rev.1 → independent review (subagent, 2026-12-19): approve with changes, 2 CRITICAL / 5 IMPORTANT /
10 MINOR. Taken into rev.2:
- C1 (a link could silently re-link a browser to whoever minted the code): minting needs the local
  operator credential plus the CLI key; the Web redeems only after a click; a browser linked to a
  different person gets `conflict`.
- C2 (`viewer` went stale): `viewer` is `{cancel, stop}` re-read with the open conversation;
  answerability moved onto the children list, which is re-read on every child event.
- I1 lost device: `cafe web --unlink-all`. I2 per-origin linking stated. I3 Mine is its own page.
  I4 every "your answer" label covered. I5 cost stated; key only on the detail route.
- M1 site list confirmed and `canLinkAsHuman`/retry text named; M2 replication confirmed; M3 MCP
  premise corrected; M4 state map instead of new DDL; M5 hash forms listed; M6/M9 key only on
  loopback/HTTPS and never forwarded; M8 resolved by C1.
- Not taken (rev.2): M7 (skip by transport): a plain-HTTP Root refuses on loopback too; remembering the
  refusal is the rule that matches the server.

rev.2 → rev.3 (§4.6, #431) → independent review (subagent, 2026-12-19): approve with changes,
0 CRITICAL / 3 IMPORTANT / 3 MINOR. Taken:
- I1 (the minting person and the Home person could differ, leaving a "linked" browser refused with no
  line): only the Home key mints; `linked` means linked to the Home person; the Home's code replaces a
  stale link.
- I2 (a member's question on an MCP client's work was answerable by nobody; the `link` line promised
  answering): the person answers every local question; the `link` line promises what linking gives.
- I3 (cancel/stop told workers the requester did it): `by` is "the person at <host>".
- M1 `!peer` in the cancel branch; M2 the key file is checked by (ino, size, mtime) — one `lstat`;
  M3 stated above.
