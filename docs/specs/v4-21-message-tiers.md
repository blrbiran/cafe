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

## Design (round 46, implementation contract — revised after the independent review)

Review of the first draft: dropping interim messages would hide progress from the model when the
person asks "how is dev doing?" and from the person's scroll-back; `cafe thread <id>` cannot run on
a read-only headless member (no bash); and several injection paths were missed. Confirmed in the
pi 1.x source: a `triggerTurn:false` custom message is appended to the session and reaches the model
as a user message, so today every interim costs context.

**Mechanism: rewrite the model's view, not the session.** pi and omp both fire a `context` event
before every model call with the messages to send (pi `ContextEvent`, omp
`extensibility/extensions/types.ts` `ContextEvent`, result `{ messages }`). The extension keeps every
`cafe-reply` message exactly as today (the person sees the full text, the session keeps it) and
registers one `context` handler that maps each `cafe-reply` message it tagged to a shorter view.
The mapping is **per message and deterministic** (it depends only on that message), so a message
looks the same to the model on every call and prompt caching is not disturbed; nothing is merged
or dropped across messages.

**Tiers, stored on the message at send time (`details.tier`).**
- `note` — a batch made only of interim replies (still sent with `triggerTurn: false`). Model view:
  one line, `Progress from <who> (thread <id>): <first 200 chars>`.
- `answer` — text this session asked for: a final reply in the regular `asked` path, the delegated
  child's conclusion in the delegation wake, the collected (wait-mode) summary. Budget 4 000 chars
  per reply, 8 000 per message.
- `other` — declines, mixed batches' interim parts, anything else carrying reply text. Budget 1 200.
- Messages without `details.tier` (older sessions) are left unchanged.
Over budget the view keeps the first ~75 % and last ~15 % of the budget with
`… [N more characters] …` and ends with
`Full text: cafe_result({ threadId: "…", orderId: "…" })` (and `cafe thread <id> --order <orderId>`
for a shell). The `cafe-order` task body is never clipped.

**`cafe_result` tool (new).** `cafe_result({ threadId, orderId? })` returns that Order's whole final
replies and result reports (the daemon's existing `/api/threads/:id/result` data, read over the
agent's own connection). It is added to the read-only tool allowlist for pi and omp
(`READONLY_RUNTIMES` in `packages/daemon/src/supervisor.ts`) and to `toolFeatures` as `result`;
the extension and the allowlist ship together, so the probe stays exact.

**Other paths.**
- `cafe_ask({ wait: true })` tool result: each reply clipped at 4 000, the whole result at 12 000,
  with the pointer.
- Collected path: total capped at 8 000 (items keep their existing clip).
- Delegation wake: `lastReply` records only final text; if the child's final already reached this
  session through the regular path (it wakes there when the close comes > 250 ms later), the close
  wake says "its reply is above" instead of injecting it again; a child's decline reason is carried
  (`other` tier).

**Playbook.** Orchestrator line (`packages/protocol/src/index.ts`): "Send an interim only when the
plan changes or something blocks." Member line in `orderPrompt`
(`packages/pi-extension/src/index.ts`, "For long work, you may send interim progress") gets the same
rule.

**Tests (`tests/pi-extension.test.ts`, `tests/runtime-probe.test.ts`).**
1. #152/#261 tests unchanged: interim messages are still sent, without a wake; digests never wake.
2. The `context` handler maps a `note` message to one line ≤ 200 chars of reply text; it leaves
   an untagged message unchanged; mapping the same message twice gives the same result.
3. A 5 000-char final reply to the session's own question: the session message is whole, the
   model view is clipped at 4 000 with the `cafe_result` pointer; a 3 000-char one is whole.
4. A 2 000-char decline is clipped at 1 200 in the model view.
5. `cafe_ask wait:true` result is clipped per reply and in total.
6. A child's final followed by its close 400 ms later injects the reply once.
7. `cafe_result` returns the whole reply; the read-only allowlist includes it for pi and omp.
8. Playbook/orderPrompt carry the interim rule.
