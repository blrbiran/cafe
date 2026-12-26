# Run one team goal

[Teams and channels](teams.md) · [中文](team-goals_zh.md)

A team can stay online between goals. Send its front door one ordinary Order with an outcome to verify and a point at which to stop. The front door decides what to delegate; Cafe does not schedule the next goal. Start with one goal on one Host and a tester who can run commands in a checkout separate from the developer’s.

## Give the team a brief

For example, to fix an export that drops the last record, send an Order based on this brief. Name your own baseline, paths, and check rather than copying the example values.

```text
Goal: an export includes the final record, including a one-record input.
Non-goals: no format, public API or buffering changes.
Baseline and scope: <base Git SHA>. Edit <export implementation> and <its tests>.
Verification: targeted. Follow <repository policy and check entry points>.
Stop: two attempts with the same failure and no new evidence, or <deadline>.
Authority: <project policy reference>. Ask before changing scope or acceptance.
Report: candidate SHA, tester's Thread/Order pair, checks run and omitted, results and blockers.
```

Use `cafe ask --json --async --channel "$CHANNEL" --to "$TEAM" --body-file "$BRIEF"`. Set `CHANNEL` and `TEAM` from `cafe team status --dir <roster-directory>`; `BRIEF` is the UTF-8 file you prepared. Use a unique team name or disambiguate it with `team@host`. Save both returned IDs: the Thread identifies the conversation, and the Order identifies this turn. With the Pi/OMP delegation tool the front door can continue when a child ends and return the final result to the original pair. A `done` front-door reply may only acknowledge the assignment; read that exact Order with `cafe thread "$THREAD" --order "$ORDER"` and look for the actual result and tester evidence.

## Pick the checks before implementation

Start with the repository's targeted checks. For the export, map “keep the last record” to the original reproduction and tests with one and several records. Note what you will defer, such as an unrelated connector suite. Run the repository's merge or release gate when you reach that milestone. The tester runs the agreed checks on a clean checkout of the candidate SHA and names the commands, results and omitted checks. If a required check is unavailable or selects zero tests, report that criterion as unverified.

For a material contract change, work across modules, a change to an acceptance assertion, or a change that is hard to undo, wait for an independent reviewer to approve the baseline, approach and checks before dispatching the affected work. Follow stricter repository rules where they apply. A small repair can go directly to independent testing. Only the owner or an authorized delegate can change the approved scope or commitment. If the export fix needs a change outside the agreed paths, record why and get authorization for a new Order that references the original pair.

Explain each material test change by the behavior it protects. An authorized behavior change, mistaken test, mechanical update or flake repair can justify an edit. For example, if a flaky check assumes a fixed wait, wait for observable completion and still verify the exact last record. Keep meaningful negative cases and precise conclusions. The observer can flag drift with a revision or exact Order reference and leaves approval and ledger writes to their owners.

## When a new request arrives mid-goal

One developer works on one request at a time. The front door hands an unrelated request to a developer who is free and has a directory of its own, and both requests go on side by side. If nobody is free and the request is not urgent, the front door queues it: it answers that the request waits and behind which goal, and the request shows as **queued**. When all the work under way is finished, Cafe gives it back to the front door, which does it and answers in the same conversation. You do not have to remind anyone. A request can wait for a day; then it fails and you see that. To change a queued request or make it urgent, replace it: `cafe ask --thread <id> --replace "<the new request>"`. On its Web page, choose **Edit the queued request**. The front door sees only the new text; the files stay unless you attach others with `--attach`. `--replace` also works on a request that has started, and then it cancels the work in progress; the Web page changes only one that still waits.

Each piece of work has one linked conversation. A retry, a fix after review or a hand-over to another member continues there, so it shows who has the piece now and what happened before. When two requests ran side by side, the front door has the merged result tested, because each was tested alone.

If Cafe restarts in the meantime, for an update or a changed setting, the waiting requests, the conversation and the work already handed out all continue. A step that was being worked on fails, and the front door hands out what is missing. If you stop the member, its waiting requests come back to you at once, and it starts a new conversation next time.

Putting a request behind a whole goal needs a Pi or oh-my-pi front door. A Codex or Claude Code member takes one request at a time: a later one shows as queued until the current run ends, and you can edit it in the same way. The time a request waits does not count against the time its work may take.

Keep your longer plans in your project, where people already plan: a backlog file or your issue tracker, with three groups. **Now** is the goal in progress, **next** is what follows it, **backlog** is everything else. Name that file in the front door's `description` in `.cafe`, and give a member write access to it. Cafe keeps the order of requests you already sent, not a backlog.

The front door handles one Order at a time and cannot see a new message while it is working. To interrupt the current goal, a person runs `cafe stop <thread>` with the goal's Thread and then sends the new request.

For something short-lived, such as a preview server for a review, add a member with its own directory and a duty such as `preview`, and say in its `description` what it runs and when to shut it down. Stop it with `cafe team stop <team> <member>`. Cafe stops the agent and names the programs it finds that the agent left running. It does not end them, because someone may still be using one. `cafe doctor` shows them again later.

## Settle a genuine disagreement

Decide authority once in a project policy, not in each review. A useful rule is: “The tester records what passed and failed. An independent, named reviewer may accept an equivalent implementation within unchanged scope. Only the project owner or an explicitly authorized delegate may narrow or retire a commitment. Only the named ledger maintainer may apply the written decision.” Neither a member’s role label nor write-enabled tools grant those permissions.

Suppose the tester expected the exporter to buffer the last row, but the developer fixed the streaming iterator without buffering. A single fresh review should carry the candidate SHA, the original criterion or its durable version, the original problem and verification, and their exact evidence refs. If the required result was to export the last row, run the original reproduction and check the edge cases and relevant resource constraints; an alternative implementation can pass without changing the criterion. If a supported input still fails, keep that requirement open. If a leftover suggestion has no independent value, propose not doing it. Rejecting or deferring a commitment requires authorization; it is not a technical pass.

Pick the eligible reviewer's address from team status. The front door can use its registered `cafe_ask` tool with that address and `wait: false` (no delegation), then `cafe_result` with the returned IDs. A person using a shell can send `cafe ask --json --async --channel "$CHANNEL" --to "$REVIEWER" --body-file "$REVIEW_BRIEF"`; that person owns the review Order. Include the original goal's two IDs and the issue reference in the brief. If a dispatch receipt is lost, look for that request before resending. When reading a result, check the author and final reply event and reject operator overrides. In CLI JSON these facts are in `replies`, not the member name in `reports`. Treat unverifiable provenance as unverified review. A digest, a member name attached to a manual report, an override, or silence is not independent review. A read-only observer needs independently obtained evidence; they cannot run the test. The front door must explicitly wait for required reviews: an independently addressed review is not automatically a child or covered by the parent's cancel. Repetition of the same objection, without relevant new code, evidence or authority, does not merit a new call.

If you use an issue ledger, keep the original report and dissent. The authorized writer records the decision, the evidence and any leftover commitment. For issuemd, use its preview, guarded apply, `check` and exact issue readback. Before any criteria change, preserve the prior wording or a durable exact version. If criteria and closure are separate writes, reread and preview each one. If the criterion, tested code or authority changed, review the affected decision; a fresh concurrency token does not authorize the old one. If a receipt is missing, read the exact issue before retrying or claiming closure; the write or an earlier step may have landed. Keep an unconfirmed ledger update separate from the implementation result.

## Park the goal

When verified, blocked, stopped or out of budget, the front door stops assigning work and returns that conclusion on the original Order. Record the IDs and state of any unfinished children and separate required reviews. If asked to interrupt a separate review that is still open, its own requester can use `cafe cancel "$REVIEW_THREAD" --order "$REVIEW_ORDER"` on the issuing Host. Record a missing confirmation as unresolved. A late result is evidence, not permission to resume. Start a new authorized Order referencing the previous one if new evidence or a new goal warrants more work.

If the round surfaced a reusable lesson, add one line to the original conclusion with the finding and the proposed repository issue, ledger entry or check. The owner decides whether to apply it to project rules.

These are team rules, not enforcement of a goal deadline across processes. [`--wait-timeout`, cancellation and team process stop](teams.md) are different actions; do not infer interruption from ending a wait or closing the front door. A restart of Cafe continues a goal in progress, but no one looks for the next goal. A standing schedule or cross-goal plan belongs outside Cafe.
