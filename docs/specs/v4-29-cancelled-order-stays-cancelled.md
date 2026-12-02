# v4-29: a cancelled Order stays cancelled; its answer never lands on another Order (r55)

Status: **rev.2** (2026-12-03). Found in the r55 v4-25 live run on the teamlab pi TUI member `tui`.
rev.1 was reviewed independently ("approve with changes"); folded in: the note rides on the next Order's
prompt instead of a runtime message (pi queues a `triggerTurn: false` message until the turn ends, omp
steers it — its place relative to the next Order was undefined); the cancelled list is keyed by orderId
(a follow-up reuses the threadId); a result report for a cancelled Order is refused too (the daemon
accepts it, which re-posts the cancelled answer); the note also says "do not decline it"; no note when
the final was already accepted; a run the person took over is not told to stop its work.

## 1. What breaks (live, r55)

1. Order B (thread `01M8VVZYVE9ZBG2QPK66T15QZD`) asked `tui` to call a dialog tool. While the dialog was
   open the person ran `cafe cancel B`. The extension's `onCancelled` marked B declined, released it and
   called `ctx.abort()`. The person pressed Esc; the tool returned "(cancelled)"; the aborted run ended
   with an empty assistant message.
2. Order C ("reply with exactly PONG-B") arrived. The model saw B's request and the tool result in its
   history and nothing saying B was cancelled. Its thinking: "I need to answer the first order with its
   result and send the second one PONG-B."
3. It called `cafe_reply({ text: <B's result>, threadId: B, finalResult: true })`. The `finalResult` branch
   ignores `threadId`/`orderId`: it submitted B's result as **C's final reply** and added it again as C's
   result report. The model's closing "PONG-B" was dropped (an explicit final had been accepted).
4. The person who asked C saw an answer to a different question, twice, with no sign anything was wrong.

Two causes: (a) the model is never told that an Order it already started was cancelled (`withdraw()`
covers only Orders pi had not reached, `!w.seen`); (b) `cafe_reply({ finalResult: true })` applies to the
active Order whatever Thread the model names.

## 2. Rule

The extension keeps `cancelledSeen: Map<orderId, { threadId, from, by }>` (bounded 256, like
`withdrawn`): an Order pi had already processed (`w.seen`) when its cancel arrived, and whose explicit
final was not already accepted (`w.finalSubmission` unset — then the answer is already in flight and
nothing is owed or refused). Orders cancelled while queued or before pi reached them keep today's
handling (dropped / r53 `withdrawn` rewrite). The list is in memory: an extension restart forgets it;
rule (b)'s mismatch check still holds then, only the "cancelled" wording is lost.

**(a) Tell the model, on the next Order.** `cancelledSeen` entries not yet told (`pendingNotes`) are
put at the top of the next injected Order's prompt (`drain()` → `orderPrompt`), not sent as a runtime
message, so the note lands right before the request on pi and omp alike:

> Before this Order: the Order from <from> (thread <threadId>) was cancelled by <by>. It needs no answer,
> report or decline from you. Answer only the Order below.

When the cancelled run had been taken over by the person at the terminal (`w.frozen`), the note says
instead: "It needs no cafe reply; continue its work only if the person at this terminal asks." The
pending notes are cleared only when the Order carrying them is seen (a withdrawn Order does not eat
them). The TUI `notify` to the person is unchanged.

**(b) A final reply or report never lands on the wrong Order.** In `cafe_reply`:

- `finalResult: true` with `threadId` or `orderId` that does not name the active Order → refuse.
  Placed after the v4-22 two-Orders check and before `finalSubmission` is set. The error names the
  active Order; when the named Order (by `orderId`, or by `threadId` whose newest cancelled entry
  matches) is in `cancelledSeen` it says it was cancelled and needs no answer; otherwise it points to
  `reportThreadId`/`reportOrderId` for an earlier Order that closed normally. It always says how to
  answer the active Order (`cafe_reply({ finalResult: true, text })` or end the turn with the answer).
- With no active Order: the delegation lookup runs first, unchanged; if it resolves a parent Order that
  is in `cancelledSeen`, refuse with the cancelled message. The final `throw` names a cancelled
  `threadId` when one matches.
- `reportThreadId`/`reportOrderId` naming an Order in `cancelledSeen` → refuse with the cancelled
  message (the daemon would accept it: a cancelled close is a closing event).
- Matching identifiers of the active Order are accepted.
- The `finalResult` description says it always applies to the active Order.

Interim replies with `threadId`+`orderId` (#209) are unchanged: the daemon marks a reply to a cancelled
Order "arrived after the task was cancelled; not used" (r52, #294). A daemon-side refusal of reports to
cancelled Orders (claude/codex members) is out of scope for this round.

## 3. Out of scope

- Rewriting the model's history of a seen Order (the r53 rewrite replaces the request; for a run already
  under way that would orphan its tool calls).
- claude/codex members: they reply through MCP `cafe_reply`, whose final path already takes explicit
  thread/order identifiers from the daemon.

## 4. Tests

- Fake pi: B seen, cancelled → the next Order's injected prompt starts with the note naming B; a
  second Order after that has no note. B cancelled while queued or unseen → no note.
- B cancelled after its explicit final was accepted → no note, no refusal entry.
- `cafe_reply({ finalResult: true, threadId: B })` while C is active → throws, names C, says B was
  cancelled; C stays open; C's run ending with "PONG-B" replies "PONG-B".
- `cafe_reply({ finalResult: true, threadId: C })` → accepted.
- `cafe_reply({ reportThreadId: B, reportOrderId: b })` → throws the cancelled message.
- Regression: delegation report path, #286 wait, v4-28 composition unchanged (existing tests).
