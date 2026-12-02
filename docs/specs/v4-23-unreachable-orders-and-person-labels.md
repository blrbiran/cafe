# v4-23 — An Order that reaches nobody creates nothing; a person's label points at their Thread (r49)

Status: rev.2 (2026-12-02; independent review "approve with changes", folded in — §6). Owner approved the direction in round 49 (ledger #278; r48 open question
"`to: <a person's label>`").

## 1. What breaks

- **#278.** `cafe ask --channel nosuchchan72 "…"` fails (`no_channel_members`) but still writes a
  failed Thread into `#nosuchchan72`, so `/api/channels` and the Web rail now list a junk channel. The
  CLI computed the warning "channel #x does not exist yet; this Order creates it" and only printed it
  on success. A typo leaves debris and the person is never told why.
- **r48 live.** orch tried to send results to the person who asked with `to: "r48"` (an `as` label).
  The daemon answered "no member or duty named r48 in team teamlab": true, but it does not say what
  to do, and orch gave up. #275 only recognises the asker up the *parent chain*, a Customer record,
  and the built-in labels `cli`/`web`.

## 2. Design

### 2.1 A fresh Order to a channel that does not exist is checked before anything is written

In `createOrderInner`, **before the attachments are moved into the Thread** (and before any kv write
or event): a **fresh** Order (no follow-up `threadId`, no escalation, no linked parent) with an
**explicit `channel`** that is **new** is checked. A channel exists when it is `default` (always), holds
a Thread (`threads.channel`, indexed), belongs to a team, carries a hide mark, or a registered Agent
(replicated registry, offline records included) lists it.

A new channel has no member by definition, so:

- without `to:` → refused (`no_channel_members`; a broadcast likewise): nobody can receive it.
- with `to:` → `explicitDecision` on a probe Order (pure, no LLM). No target → refused with that
  decision's code (`unknown_team`, `recipient_is_person`, …). A target → the decision is **reused** as
  the Order's routing (no second routing that could disagree or race a disconnect).

The error text is "`<reason>`; channel #`<name>` does not exist, so nothing was created (did you mean
#`<close>`?)", the suggestion drawn from the same sources as "exists". The HTTP status is 400 with
`{error, message}`; the Web composer shows the message inline (it already does for any error) and
keeps the files for the retry.

### 2.2 The CLI says what happened on every failure path

`cafe ask` appends its warnings to the error text when routing fails after creation, so the
"this Order creates it" line is never lost (it is not printed when the daemon refused before
creating, because then it would be false). The CLI's existence check reads `/api/channels?all=1`, so
a hidden channel is not called new.

### 2.3 `to: <label of a person who asked>` says it is a person and where to answer

Only where the answer was going to be **unknown** (`unknown_team` / `unknown_duty`) — never in place
of a real member's or duty's state (`no_online_barista`, `not_in_roster`, `ambiguous_duty`) — the
daemon checks whether the name is the label of a **person who asked** (the `parentAsker` test: a
Customer record, or no record and a `cli:` id):

1. Threads the sender took part in (`listThreadsByParticipant`, newest 200). Found → `recipient_is_person`
   naming that Thread: if the sender's Order there is still open, "your final reply there reaches
   them"; else the `cafe_reply` report call with `reportThreadId`/`reportOrderId`.
2. Otherwise the newest 300 Threads. Found → `recipient_is_person`, "answer in the Thread where they
   asked you" — **no Thread id**: it is another conversation, and a report there would fail
   `not_a_target` anyway.

A label is free text, so a duty or member with the same name always wins; the #275 "both a duty and a
person" refusal stays limited to Customer records and `cli`/`web`. The parent-chain asker still wins
first, unchanged. Cost: two bounded reads, only on a path that already failed. A busy sender may miss
older Threads (then the old "unknown" answer stands).

## 3. §4 invariants kept

- A person is never a duty (#275); this only gives a better answer where the result was already a
  failure. Failure codes for existing paths are unchanged except the new person hint.
- Channels are scopes, not permissions; an explicit `to:` may still cross channels and still creates
  a new channel when it reaches someone.
- A hidden channel is only a marker: it counts as existing.

## 4. Tests

- Daemon (`tests/new-channel-guard.test.ts`): fresh Order to a new channel → 400, nothing written,
  channel list unchanged, "did you mean #…"; an unknown `to:` → `unknown_team`; the refused upload is
  still usable by the corrected retry; `#default` on an empty network accepted; a reachable `to:`
  creates the channel; an existing channel with nobody eligible records a failed Thread as before.
- CLI: `cafe ask --channel <typo>` exits 1 with the refusal, no "this Order creates it", no channel.
- Recipients: an Agent writing `to: <label of a person who asked it>` gets `recipient_is_person`
  naming that Thread; a duty named like a stale `as` label still resolves to the duty.

## 5. Non-goals

No deletion or merging of existing junk channels (hide covers them, #119). No change to routing
scores, so `routing:eval` is unaffected (the guard runs before the router).

## 6. Review (rev.1 → rev.2)

Independent review, "approve with changes"; folded in: (1) `default` always exists (the Web composer
always sends a channel); (2) the guard runs before `commitAttachments`, on a probe Order; (3) the
pre-routed decision is reused, and without `to:` the rule is simply "refuse" (a new channel has no
member), so no router/front-door/observer/`collect` path can disagree; (8) step 2 gives no Thread id,
step 1 says "your final reply reaches them" while the sender's Order is open; (9) the person hint
only replaces "unknown" answers; (10) the CLI check uses `?all=1`.
