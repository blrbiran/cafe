# v4-26: what an observer's "watch" means, and how it records (r52, #289 and #290)

Status: draft (2026-12-02), for independent review.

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
2. **The preview keeps both ends.**
   - When the latest reply is longer than 400 characters, `lastReplyText` keeps the first 120 and the last
     280 characters, joined by `" … "`, and `lastReplyTruncated` stays `true`.
   - The tail is where test output, errors and the final verdict usually are.
   - The protocol field keeps its name; an old observer just shows the new text.
3. **Read-only observer and recording (#290 a).**
   - `cafe team start/sync` warns when a read-only observer's description talks about recording. The
     warning matches `record|ledger|台账|write to|log to`, case-insensitive; it is only a warning, never a
     refusal. It reads: "<obs> is read-only, so it cannot record anything itself. To let it record, set
     access: write and give it a directory of its own (outside the team directory, or its own git
     worktree) with cafe team trust-path; otherwise it only reports to <orchestrator>."
   - The read-only observer's playbook adds: "If your description asks you to record something, you cannot
     write files: send the orchestrator the exact entry to record."
4. **Write observer placement (#290 b).**
   - When the refused member is an observer, the overlap refusal says: "an observer that records needs a
     directory of its own: for example dir: ../<team>-notes, then cafe team trust-path . <obs>
     ../<team>-notes".
   - No narrow "ledger-only" permission is added. pi/omp cannot enforce one (point 5), so it would be a
     promise we do not keep.
5. **Say plainly that `dir` is not a boundary for pi/omp (#290 c).**
   - The write observer's playbook: "Your tools are not confined to your directory; only write the ledger
     named in your description."
   - `cafe team status` for a write pi/omp member: "(can run commands and change files; not confined to its
     directory)". codex/claude keep "(… confined to its directory)".
   - The README and v4-24 already say "not confined to dir". The observer paragraph repeats it.
   - Not proposed: a filesystem sandbox for pi/omp. Their tools run as you, and there is no runtime
     sandbox to enforce one.

## 4. Not covered

- **Waking observers on ordinary activity** (for example once per closed Thread) would reverse #152/#172
  and needs an owner decision. The end-of-run question (proposal 1) covers ledger criterion 2 without it.
- **A real filesystem sandbox** for pi/omp writers.

## 5. Acceptance (no paid model calls)

1. Playbooks:
   - the observer playbook has the watch sentence;
   - the orchestrator playbook has the end-question sentence only when the roster has an observer;
   - the read-only observer playbook has the record sentence;
   - the write observer playbook has the not-confined sentence.
2. A digest for a 2195-character reply whose last 200 characters contain `NODE_TOO_OLD` shows
   `NODE_TOO_OLD` in `lastReplyText`. Replies of 400 characters or fewer are unchanged.
3. `team sync` with a read-only observer whose description says "Records … in the ledger" prints the
   warning. Without that wording it prints nothing.
4. A write observer at `dir: .` under a TUI front door is refused with the notes-directory sentence.
5. `team status` marks a write pi/omp member "not confined to its directory".
6. Regression: the observer still never receives routed Orders, and digests do not trigger a turn.
