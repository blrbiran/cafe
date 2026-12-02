# v4-28: a pi/omp member's reply keeps what it wrote earlier in the run (r54, #297)

Status: **rev.3** (2026-12-03; rev.3 folds in the branch code review), owner direction "按你的建议" (2026-12-03): keep the last message whole,
keep earlier text, drop short narration that only introduces a tool call. No Web change.
rev.1 was reviewed independently ("approve with changes"); folded in: the narration test is one short
line, not a length alone (the ledger's own 88-char multi-line probe evidence was dropped by rev.1);
text written after another Order's wake stays out; the earlier part is bounded so the asker's 4 000-char
view still holds the whole final text; an earlier text equal to an interim reply is dropped; text
blocks of one message are joined with a blank line.

## 1. What breaks

- A pi/omp member answers an Order through the extension: when the run ends, `finish()`
  (`packages/pi-extension/src/index.ts`) sends `w.lastText` as the final reply. `message_end` replaces
  `w.lastText` with every assistant message that has text, so only the **last** one survives.
- Live (r78, ledger #297): dev2 wrote a 1007-char receipt with the commit, the command and the
  clean-tree result **in the same message as a `bash` call**, then closed with a 435-char "State after
  the order is unchanged …". The Thread shows only the closing line; the receipt exists only in the
  worker log. A controlled probe (`PROBE-EVIDENCE…` + tool call, then `PROBE-DONE`) reproduces it
  deterministically with a fake pi (`cafe_dogfooding/probes-20261202/r78-last-message-wins.mts`).
- Why it matters to the person: the member believes it reported (it wrote the text), the asker sees a
  one-liner, and nobody is told. It erases exactly the honest receipt #285 asked for, and `--full`
  cannot recover it because the text never left the member.
- Scope: pi and omp only. claude/codex members answer with `cafe_reply` (MCP) themselves. An explicit
  `cafe_reply({ finalResult: true })` already bypasses `w.lastText` and is unchanged.

## 2. Options considered

- (a) **Chosen.** The reply is the last text whole, preceded by the earlier texts of the run in order,
  except short narration that only introduces a tool call.
- (b) Join every text. Nothing lost, but a long tool-heavy run turns into a log of "Let me check X"
  lines; that lands in the asker's context (the front door is a model too) and in the Feed. Rejected.
- (c) Keep the last text and add a "dropped N chars" note. Visible, but the evidence is still lost.
  Rejected.
- Ledger option 2 ("fall back to the previous text when the last one is short") decides by the length
  of the *answer*, which is the part we must never cut. Rejected.

## 3. Rule

Per Order run (from the moment pi processes the injected `cafe-order` message, `w.seen`, until the run
ends; the same reset as today's `lastText`), the extension records each assistant message's text —
its `text` blocks, each trimmed, joined by a blank line — with two flags: whether the message also has
a `toolCall` block (pi and omp both use that type; `thinking`, `redactedThinking`, `image` and omp's
server-side tool blocks carry no reply text and are ignored, as today), and whether it was written for
**another trigger** (below). A message with no text records nothing.

**Another trigger.** pi can deliver, inside the same run, a wake that is not about this Order: a
`cafe-reply` wake for a Thread this run did not ask (a delegated child of another Order, a report, an
answer to an ask from an earlier run) or a `cafe-observation`. Only messages that **woke** the agent
count: the extension marks them `details.wake: true` when it sends them with `triggerTurn: true`. A
digest, an interim note or a roster note is sent without a wake; pi appends it at the next turn
boundary of the same run, and it changes nothing (code review r54: treating a digest as a trigger
dropped a receipt written after it — the r78 symptom again). After a foreign wake, recorded texts are
marked foreign until a wake for a Thread this run asked arrives: a Thread `cafe_ask` created while
this Order was active and seen, whose parent (if any) is this Order — not a person's `/cafe ask`, not
a step of another Order.

At `finish()`, when no explicit final was accepted (a rejected explicit final falls back here, as
today) and the Order was not declined:

1. **The final text** is the last recorded text (today's `lastText`, foreign or not — unchanged). It is
   always kept whole.
2. **Earlier texts** are the recorded texts before it, in order, minus:
   - **narration**: one line (no newline, no backtick) shorter than `NARRATION_CHARS = 160`, from a
     message that also calls a tool ("I'll run the tests now."). A multi-line text, one with code, or
     one without a tool call is kept. A one-line `commit abc123` beside a tool call counts as
     narration and is dropped — accepted: such a line is normally repeated in the final text;
   - foreign texts (above);
   - an exact (trimmed) duplicate of the final text or of an interim `cafe_reply` sent in this run.
3. **Bound**, so the asker still sees the whole answer: the asker's model receives a reply clipped to
   4 000 chars, keeping the first 75 % (`clipForContext`, `CONTEXT_BUDGET.answer`). The earlier part
   keeps at most `min(3 000, 3 600 − final length)` chars (never below 0), newest texts first, whole
   texts only except the oldest kept one which may be cut at its start (when at least 200 chars fit).
   When anything is left out, the earlier part starts with `[… N characters written earlier in this run
   are not included]`; when nothing earlier fits, the reply is that marker line and the final text —
   unless the marker itself would push the reply past the asker's 4 000-char view, then the final text
   alone. The final
   text is not clipped here; the daemon has no length cap on an implicit reply (as today), so the
   implicit reply stays at most `max(final, ~3 600)` plus the marker.
4. **The reply** is the kept earlier texts and the final text joined by a blank line. With no earlier
   text kept and nothing left out, the reply is the final text: identical to today for a message with
   one text block; a message with several text blocks now joins them with a blank line (before: no
   separator), and a string content is trimmed.
5. Unchanged: a human message (`frozen`) still stops recording — text after it answers the human;
   text recorded before it stays. No text at all still declines ("no answer produced" / aborted /
   human took over). An omp run with `willContinue` composes once, at the last `agent_end`/settle.

Why one short line: lead-ins observed in teamlab logs are one sentence (40–150 chars); a receipt
with evidence spans lines or carries code. A misjudged long lead-in costs one line in the reply.

## 4. Playbook

Add one line to the **member** playbook on pi/omp only (claude/codex members reply with `cafe_reply`
themselves): "End your run with the complete answer, including the evidence; a short closing line
alone loses it." The line above it now says "Keep the reply to the point" instead of "short", so the
two do not pull against each other. The orchestrator's wording is unchanged: it usually ends with
`cafe_reply({ finalResult: true })`, and the new line must not suggest that ending the turn replaces
that call. The rule does not depend on the playbook.

## 5. Not changing

- No protocol or daemon change: the reply is still one `order.replied` with `final: true`.
- `lastAssistantText()` keeps its exported meaning (last assistant message text); its tests stay.
- No new progress/note events; no Web change. The Feed preview and the digest's `lastReplyText`
  keep the start and the end, so the closing line stays the visible tail.

## 6. Plan and tests

1. Pure composer `composeRunReply(texts, interims)` exported from the extension, with unit tests:
   single text → identical; the r78 probe text (multi-line, 88 chars, with a tool) kept before
   `PROBE-DONE`; one-line lead-in + tool dropped; short text without tool kept; one-line
   `commit abc123` + tool dropped; duplicates of final/interim dropped; foreign dropped; bound with
   marker and `final` length 3 600+ → marker + final; asker view: `clipForContext(reply, 4000)` still
   contains the whole final text when the earlier part is long; empty → undefined.
2. `Working` gains `texts`, `interims`, `ownThreads`, `foreign`; `message_end` records; `track()` adds
   threads asked during the active Order; the interim `cafe_reply` path records its text; `finish()`
   uses the composer.
3. Extension tests (fake pi, `tests/pi-extension.test.ts`): the r78 shape replies with both, evidence
   first, ending `PROBE-DONE`; lead-in + tool then answer → answer only; an explicit final still wins;
   a rejected explicit final falls back to the composed reply; text after a human message ignored;
   a foreign `cafe-reply` wake mid-run keeps its text out of the earlier part.
4. Playbook line + test.

## 7. Acceptance (ledger #297)

1. The r78 probe: `cafe thread <id>` and `--json` `order.replied.text` contain `PROBE-EVIDENCE-START`,
   `final` true, ending with `PROBE-DONE`.
2. A single-message Order reply is unchanged; `lastAssistantText` assertions unchanged.
3. Explicit `cafe_reply({ finalResult: true })` and the frozen (human took over) semantics unchanged.
4. #285 retest: dev2's clean-tree receipt reaches the Thread.
