# v4-26: what an observer's "watch" means, and how it records (r52, #289 and #290)

Status: **rev.2** (2026-12-02). An independent review approved it with changes; they are folded in below.
- The blocker: a reply is clipped to 600 characters when it is written to the meta, so the preview must
  come from the journal.
- Owner decisions still open are listed in §4.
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
7. **Handoff §4.** The stale line "A digest wakes one turn" becomes "digests are display-only; an observer is
   woken for failed Orders and members waiting for input (v4-25), and answers explicit Orders".

## 4. Not covered

- **Owner decision: "during the run" becomes "at the end".** #289 criterion 2 asks for anomalies to be
  found during the run. Without waking observers on ordinary activity, which would reverse #152/#172 and
  cost one turn per interval per observer, an anomaly is found only when the orchestrator asks at the end.
  - Recommended: keep #152/#172 and accept the end question.
- **Owner decision: a read-only observer cannot read a Thread's detail itself.** `order/result` answers
  only the asker.
  - The alternative is to let an observer read any Thread its channel's digest showed. That changes
  authorization, so it is not done here.
  - Read-only observers ask the orchestrator; write observers run `cafe thread`.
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
