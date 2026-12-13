# v4-26: what an observer's "watch" means, and how it records (r52, #289 and #290)

Status: **rev.5**. [Order waits and observer close-out](../superpowers/specs/2026-12-13-cafe-order-waits-and-observer-close-design.md) supersedes the mandatory end-question default below. Directly requested observer review, explicit blocking waits, the watch and digest transport, and silent recording are still available.

rev.2 shipped in r52 after an independent review (the blocker: a
reply is clipped to 600 characters when it is written to the meta, so the preview must come from the
journal).
- rev.3: the owner settled §4 (2026-12-02, "按你的建议"): (a) the end question stays; (b) **changed** —
  an observer may read the Threads of its own channels itself (§3 point 7). An independent security
  review (r53) approved it with changes: one blocker (identity fields are client-supplied, so the
  roster and a loopback connection authorize, never the record) and mediums on channel scope and on
  what is returned; all are folded into point 7.
- No Web UI change, so the prototype rule does not apply.

## 1. What breaks

These are ledger r73/r74 findings.

- **#289 (a): a watch Order closes on its first reply.** The orchestrator sends the observer "START WATCH".
  The observer acks, the Order closes, and later the orchestrator writes "mon watched the run and reported
  no anomaly". Nothing shows whether the observer actually looked again.
- **#289 (b): digests never wake the observer.** r37 #152/#172 made ordinary digests display-only: the
  observer gets a turn only for a failed Order (and, since v4-25, for a member waiting at a dialog). In a
  normal run it takes no turns at all.
- **#289 (c): the digest preview hides where failures are.** The preview keeps the first 200 characters of
  the latest reply. In r73 the only process failure (`bash` blocked by `NODE_TOO_OLD`) was at character
  1996 of 2195, so it never showed.
- **#290 (a): a read-only observer cannot record.** Its description says "Records confirmed anomalies in
  <ledger>", but its playbook says it cannot run commands, so it never records.
- **#290 (b): a write observer is refused in the team directory.** The natural `dir: .` overlaps the front
  door's terminal, and the refusal does not say what an observer should do instead.
- **#290 (c): a write observer is not confined.** For pi/omp, `access: write` is the full tool set acting
  as you. An observer wrote outside its `dir`, and nothing said this was possible.

## 2. Constraints (§4)

- Observers are never routed to; digests stay display-only (r37 #152/#172). This spec does **not** wake an
  observer for ordinary digests: that costs a model turn every interval for every observer.
- **Provenance is recorded, not inferred.** Nothing here classifies reply text as an "anomaly"; the
  observer model does that when it is asked.
- An explicit `to:` reaches an observer (r73 did this), and that is the only wake this spec adds.

## 3. Proposal

1. **A watch is "digests + one question at the end", said in plain words.**
   - **Observer playbook.** "When asked to watch: reply that you follow the channel through digests, that
     you are woken for failed Orders and members waiting for input, and that you will answer when asked
     for what you saw. Do not promise continuous watching."
   - **Orchestrator playbook,** only when the roster has an observer. "Before your final report on work
     that involved several members, ask <observer> with to: "<observer>" what anomalies it saw since you
     started, and quote its answer. Never say the observer watched or found nothing unless it answered
     that question."
   - The digests are already in the observer's context (display-only messages). The end question is the
     one turn that reviews them. It costs one turn per run instead of one turn per interval.
2. **The preview keeps both ends, read from the journal.**
   - `meta.replies` is clipped to 600 characters when written, so the digest reads the latest final reply
     with the existing journal-backed `fullLatestReply()`, the same one #274 uses.
   - Over 400 characters, `lastReplyText` = the first 120 + `" … "` + the last 280 characters.
   - `lastReplyTruncated` stays `true`, and a new `lastReplyLength` gives the full length.
   - The pi/omp digest drops its trailing `…` when the text already carries the tail.
   - The Bridge (codex/claude) digest shows `lastReplier` and the preview too; today it drops them.
   - No consumer relies on the field being a prefix: only the pi test does, and it is updated.
3. **Read-only observer and recording (#290 a).**
   - `cafe team start/sync` warns when a read-only observer's description talks about recording. The
     warning matches whole words `\b(record|records|recording|ledger|write to|log to)\b` or `台账`,
     case-insensitive. "catalog to" does not match. It is a lint on text the person wrote, never a refusal
     and never a behaviour change. It reads: "<obs> is read-only, so it cannot record anything itself. To let it record, set
     access: write and give it a directory of its own (outside the team directory, or its own git
     worktree) with cafe team trust-path; otherwise it only reports to <orchestrator>."
   - **Every** read-only observer's playbook (not only the ones that match) adds: "If your description asks you to record something, you cannot
     write files: send the orchestrator the exact entry to record."
4. **Write observer placement (#290 b).**
   - When the refused member is an observer, the overlap refusal says, **instead of** the #288 worktree hint: "an observer that records needs a
     directory of its own: for example dir: ../<team>-notes, then cafe team trust-path . <obs>
     ../<team>-notes".
   - No narrow "ledger-only" permission is added. pi/omp cannot enforce one (point 5), so it would be a
     promise we do not keep.
5. **Say plainly whether `dir` is a boundary (#290 c). This depends on the runtime.**
   - `renderTeamPlaybook` takes an optional `runtime`. The daemon passes the record's agent kind, and the
     CLI passes `bin ?? agent ?? team agent`.
   - **pi/omp** (or unknown) write observer: "Your tools are not confined to your directory; only write the
     ledger named in your description."
   - **codex/claude** write observer: "Your tools are confined to your directory; the ledger must be
     inside it."
   - `cafe team status` for a headless write member:
     - pi/omp: "(can run commands and change files; not confined to its directory)";
     - codex/claude: "(can run commands and change files inside its directory)".
   - The README observer paragraph says the same.
   - Not proposed: a filesystem sandbox for pi/omp.
6. **The end question's edge cases** (the orchestrator and observer playbooks):
   - The observer gives no answer (offline, busy, no reply): the orchestrator says "the observer did not
     answer". It never leaves the observer out, and never claims a watch.
   - The observer states the time span its digests cover. It only has digests since its own start; the
     cursor never replays.
   - With several observers, ask each one.
   - A front door without `delegate` asks after its members have replied, before its final reply.
   - The trigger is "any run where you assigned work to a member". "Several members" was not checkable.
   - The question Thread appears in a later digest like any Thread. Digests never wake, so it costs nothing.
7. **rev.3: an observer reads its own channel's Threads (owner decision (b)).**
   - Why: a read-only observer could not read a Thread's detail, so it asked the front door, which
     spends the front door's turns and context to relay text the observer's digests already preview.
     A write observer can already run `cafe thread` on any Thread, and any loopback process can read
     every Thread over HTTP without a token (`/api/threads`, server.ts loopback rule). The read-only
     observer is shut out only because its model has no shell — so a channel-scoped read for it adds
     no exposure on its own Host.
   - **A separate method, `observer/read`** (review finding 5). `order/result` stays "only the asker",
     unchanged and strict.
   - **Who (review blocker 1).** Identity fields (`observer`, `channels`, `team`, `member`) are
     client-supplied, so none of them authorizes. The daemon answers only when **all** hold:
     - the peer connected over **loopback** to this daemon (the same trust as loopback HTTP); a
       cross-host peer is refused — its own Host answers it, or nobody does;
     - this daemon holds the **authoritative, not removed** roster for the record's `team`/`teamChannel`
       (`teamRecords`), and that roster's member named `member` has `observer: true`.
   - **Which Threads (review 2).** The channels come from the **roster entry** (`channels`, else the
     team channel), never from the record. A roster observer is not given `default` unless its roster
     entry lists it. A Thread's channel is `meta.channel ?? "default"`; a child or clarification Thread
     without its own channel takes its parent's. A mirror (a copy of another Host's Order) is refused.
   - **What (review 3–4).** The resolved `orderId` (default: the Thread's latest Order), its `status`
     (an open Order is marked as still running), the Thread `summary`, the Order `body` (clipped to
     8 000 characters with the full length), final replies through `orderReplyView` (audit-only and
     awaiting-owner replies stay hidden; an operator override is labelled as one), result reports and
     declines. Attachments: name and size only. Text is clipped like `cafe_result`.
   - Every refusal (no Thread, other channel, not an observer, not loopback, mirror) is the same
     `not_found` "no Thread you can read here", so ids cannot be probed.
   - **Tool.** `cafe_result` keeps its name; for an observer session (identity `observer: true`) without
     a local record of asking, it calls `observer/read`; its description adds "an observer may read any
     Thread in its channels". A refusal says: ask the orchestrator.
   - **Playbook.** The read-only observer line "ask the orchestrator when you need a Thread's detail"
     becomes "to read a Thread in full, call cafe_result({ threadId }) with the id from the digest; ask
     the orchestrator only if that fails".
   - Not changed: observers are still never routed to, digests still do not wake, and reading is
     read-only (no reply, cancel or answer rights).
   - Honest limit: on its own Host a process can still claim an observer's name — but such a process can
     already read everything over loopback HTTP; this method adds nothing there. A launch proof for
     headless members is out of scope.
8. **Handoff §4.** The stale line "A digest wakes one turn" becomes "digests are display-only; an observer is
   woken for failed Orders and members waiting for input (v4-25), and answers explicit Orders".

## 4. Not covered

- **Decided (owner, 2026-12-02): "during the run" becomes "at the end".** #289 criterion 2 asks for
  anomalies to be found during the run. Waking observers on ordinary activity would reverse #152/#172
  and cost one turn per interval per observer; hard anomalies (a failed Order, a member at a dialog)
  already wake it. The orchestrator's end question covers the rest before its final report.
- **Decided (owner, 2026-12-02): an observer reads its own channel's Threads** — §3 point 7 (rev.3).
- #290 criterion 3 (a real observer writes the ledger) needs a model call: it is a dogfooding check, not
  part of this acceptance.
- **A real filesystem sandbox** for pi/omp writers.

## 5. Acceptance (no paid model calls)

1. Playbooks:
   - the observer playbook has the watch sentence;
   - the orchestrator playbook has the end-question sentence only when the roster has an observer;
   - the read-only observer playbook has the record sentence;
   - the write observer playbook has the not-confined sentence.
2. A real 2195-character final reply driven through the daemon, with `NODE_TOO_OLD` near character 2000:
   the digest's `lastReplyText` contains it, and `lastReplyLength` is 2195. Replies of 400 characters or
   fewer are unchanged.
3. The lint warns for "Records … in the ledger". It stays silent for "catalog to" and for a write observer.
4. A write observer at `dir: .` under a TUI front door is refused with the notes-directory sentence.
5. `team status`: a write pi/omp member shows "not confined to its directory", and a write codex member shows
   "inside its directory".
6. Regression: the observer still never receives routed Orders, and digests do not trigger a turn.
7. rev.3: a roster-backed observer on loopback reads a Thread of its roster channel through
   `observer/read` without `orderId` (resolved orderId, status, body, final replies, report). The same
   `not_found` for: a Thread in another channel; a default-channel Thread when the roster entry does
   not list `default`; a self-declared observer (record says observer, roster does not); a removed or
   non-authoritative roster; a non-loopback peer; a mirror. A child Thread without a channel follows its
   parent. An audit-only reply stays hidden and an operator override is labelled. `order/result` is
   unchanged for non-askers. The read-only observer playbook names `cafe_result` for detail.

## rev.4 (round 56, owner-approved): a blocking ask has a limit

The end question to an observer is a blocking `cafe_ask({ wait: true })`. An observer that is online but
busy or stuck keeps its Order alive with heartbeats, so the front door could hang until the 2 h idle
window or the 6 h hard limit. Offline observers are already refused at routing.

- `wait: true` blocks at most 10 minutes (`CAFE_ASK_WAIT_MS` for tests). No new parameter: the default is
  what users want, and a schema change would hit running members (#200).
- At the limit the call returns the replies so far and says the Order is still running and not
  cancelled; "do not resend". The Order is never cancelled.
- The rest arrives as an ordinary `cafe-reply` wake (plain Order) or as the delegated child's close wake
  (`delegate: true`), once.
- Independent review (approve with changes), folded in: a handed-back plain Order is marked
  `handedBack`; its close wakes even with no new text when no conclusion arrived (failed, deadline), and
  a cancel by someone else wakes once with "no answer will come". The hand-back keeps `collect: "all"`.
  A delegated hand-back keeps an ordinary (non-waking) entry like a non-wait delegate, is told "do not
  report the parent yet" with the parent IDs, and a final already shown in the tool result is not
  repeated by the close wake. "A final answer is above; the Order has not closed yet" when one arrived.
- Acceptance: `tests/pi-extension.test.ts` "r56 #289" (plain and delegated: returns at the limit, the
  Thread is still working, the late answer wakes exactly once; a handed-back Order that is cancelled or
  fails without an answer wakes once; collect mode is kept).

## 6. rev.4 — #350: recording is silent (#350, 2026-12-13)

r137 (ledger `issue-20261119.md`, `3d2549b`) recorded six ordinary Orders over the run, each a
front-door model turn of 20–60 s. Five related sends concerned individual ledger entries. The front door's
explanatory reply became "evidence" for the next entry, so the observer notified again. The old
observer line "Then tell the orchestrator in one line which entry you wrote" was the amplifier; it is
the default every team receives.

- The observer playbook says recording is silent, and the front door is woken only when it must act
  now, for example an unattended blocker or an ongoing wrong delivery. Related urgent findings are
  batched; routine findings stay for the review.
- An acknowledgement or explanation does not create another finding by itself. Do not notify again
  about the same finding; independently verified new facts still belong in the record.
- A read-only observer still forwards entries — one batch when asked what it saw, never one message per
  entry.
- The orchestrator's end question is unchanged: silent recording is reviewable because the front door
  asks before its final report when it assigned work. A solo run does not add an automatic review
  turn; a read-only observer can also report routine findings in its next explicitly requested review.
- Not in this slice: a non-waking notice channel, digest wake budgets, and `#392`'s busy-Thread append.
  Those need one protocol/schema boundary shared with `#392`, not a second ad-hoc channel.

Acceptance (extended §5):

8. For both observer access modes the playbook carries the silent-recording rule and the "act now"
   criterion, and carries no "tell the orchestrator in one line" sentence (`tests/observer-watch.test.ts`).
9. Dogfooding: the same team shape as r137 records N entries in one run; the front door takes one
   end-review turn, not N. A model-following check, recorded in the ledger — not a unit test.
