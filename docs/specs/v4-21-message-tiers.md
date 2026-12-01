# v4-21 — Message tiers for team members (#271, brainstorm draft)

Status: owner decisions taken (2026-12-01, round 46): Q1 = two budgets (1 200 chars in general,
4 000 for the answer this session itself asked for — a delegated child's conclusion or a reply to
its own cafe_ask); Q2 = progress notes are folded into the next wake automatically. The "Design"
section below is the implementation contract.

## What already holds (checked against the code, round 45)

The tester's criteria 1–4 are mostly met today; the issue reads the code as if every interim woke
the model:

- `packages/pi-extension/src/index.ts` coalesces text events per Thread for `REPLY_COALESCE_MS`
  (250 ms). A batch made only of interim replies is sent with `triggerTurn: false` — shown, not a
  turn (`#152`, covered by `tests/pi-extension.test.ts` "coalesces interim replies into one wake").
- A conclusion (final reply, decline) or `order.closed` in the batch wakes immediately.
- Digests are `triggerTurn: false` (`#261`); heartbeats never reach the model.

So "five interims in one tick → at most one wake" and "interim-only → no wake" hold. What is missing
is a **policy for how much text reaches a member's context**, which is where the cost is.

## The real gap

1. **Long conclusions are injected whole.** A child's 3 000-char review lands verbatim in the front
   door's context on every wake; a team task with five children can push 15 k chars into one turn.
2. **No tier between "wake now" and "show silently".** Everything is either a turn or a display
   message. There is no "deliver at the next natural turn, summarized", which is what most progress
   and observation traffic wants.
3. **Members are told to send interims, not how much.** The playbook rewards chattiness.

## Options

A. **Three tiers, decided by the event, not by the sender.**
   - *act* — the Order's conclusion, a decline/failure, a clarification for me, a delegated child
     closing: wake now (today's behaviour).
   - *note* — interim progress, a sibling's reply: no wake; folded into the next turn's context as
     one line per Thread ("dev: 3 progress notes, latest: …").
   - *ambient* — digests, roster changes: no wake; available on request (`cafe_digest`).
B. **Budgeted injection.** Any injected text over N chars (default 1 200) is replaced by its first
   lines + a pointer (`cafe thread <id>` / a tool call that fetches the rest). The full text stays
   in the Thread (#123/#274 already give the "full" read paths).
C. **Sender-declared priority** (`cafe_reply({priority})`). Rejected for now: agents mark everything
   urgent; the receiver-side, event-based tiering in A is harder to game.

Recommendation: A + B, receiver-side in the extension, no protocol change for A; B needs one tool
(`cafe_read_result`) or reuses `cafe thread` via bash. Playbook: one line on "send an interim only
when the plan changes or something blocks".

## Questions for the owner

- Q1: the injection budget (1 200 chars?) and whether the front door's *child conclusion* is
  exempt (it is the material it must summarize).
- Q2: should *note* lines be folded into the next turn automatically, or only listed by a tool?

## Acceptance (when scheduled)

1. Existing #152/#261 tests unchanged.
2. A 3 000-char child conclusion reaches the front door as a summary + pointer when over budget;
   the full text is one tool call away.
3. Five interims from two children produce no wake and one folded line per child in the next turn.

## Design (round 46, implementation contract)

Everything is receiver-side in `packages/pi-extension/src/index.ts`; no protocol or daemon change.

**Tiers (decided by the event).**
- *act* (wakes now, unchanged): a final reply or decline to an Order this session asked, the
  Order's close, a delegated child's close, clarifications, observer failure reviews.
- *note*: a batch made only of interim replies (today sent as a non-waking `cafe-reply` with its
  full text, which still lands in the session context). It is no longer sent as a message.
  The extension keeps, per Thread, `{ who, count, latest (≤ 200 chars), at }` and shows the person
  a one-line `ctx.ui.notify` (UI only, not model context). The next *act* message this session
  sends (for any Thread) starts with one folded line per Thread with notes:
  `Progress since your last turn: dev (thread 01…): 3 notes, latest: "…"`, then the notes are
  cleared. Notes older than the Order's close are folded into that close's message.
  Bounded: at most 20 Threads, oldest dropped.
- *ambient*: digests and roster/team messages stay as they are (`triggerTurn: false`).

**Budgets (Q1).** Injected reply text is clipped by `clipForContext(text, budget, pointer)`:
over budget it keeps the first ~75 % and the last ~15 % of the budget, joined by
`… [N more characters] …`, and ends with `Full text: cafe thread <threadId>`.
- 4 000: the answer this session asked for — a final reply in the regular `asked` path and the
  delegated child's conclusion in the delegation wake.
- 1 200: everything else that carries reply text (interim text inside a folded note is already
  200; a decline reason; the collected results summary keeps its existing per-item clip).
- The Order body injected as `cafe-order` is the task itself and is never clipped.

**Playbook.** The orchestrator line "Send interim progress while delegated work is pending" becomes
"Send an interim only when the plan changes or something blocks; progress is shown to the person
without waking anyone." (members get the same one-liner).

**Tests (`tests/pi-extension.test.ts`).**
1. #152/#261 tests unchanged in meaning (interim-only → no wake; digest → no wake).
2. Interim-only batches send no `cafe-reply` message; the next final reply's message starts with
   the folded progress line (count + latest) and the notes are then cleared.
3. A 5 000-char final reply to the session's own question arrives clipped at 4 000 with the
   pointer; a 3 000-char one arrives whole; a delegated child's 5 000-char conclusion likewise.
4. A 2 000-char decline reason is clipped at 1 200.

