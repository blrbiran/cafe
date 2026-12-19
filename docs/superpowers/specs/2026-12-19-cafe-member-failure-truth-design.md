# A member's failure says what happened, whether anything was done, and the fix reaches the session

Round 161. Status: rev.2 (independent review: approve after changes; every point adopted, see the review record).

## 1. Problem (seen in real use, 2026-12-18)

An agent asked `pstack` (a Claude Code session in a terminal, `claude·tui`) the same question three times within a minute. The first two failed with:

> pstack#1 declined: the session could not answer: error (it had started before it stopped: review the thread before sending it again)

The session's own transcript shows Claude Code ended both turns with an API error, `model_not_found`, and showed: "There's an issue with the selected model (group/smart[1m]) … Run /model to pick a different model." Someone at that terminal ran `/model`; the third ask worked.

Three things went wrong, and each has one cause:

1. **The reason was dropped.** `claude-plugin/hooks/register.ts` posts `/done` with `error: 'error'` and the turn's visible text in `text`. `session-host.ts` builds the decline from `b.error` alone. Codex already passes `turn.error.message`; only the Claude path loses it.
2. **"It had started" is almost always true, so it says nothing.** `started` today means "the turn began". For a session in a terminal a failed turn nearly always began, so every failure tells the asker to review the thread before resending, including this one, where nothing ran. The field exists (v4-30, `engine.ts`: "whether the agent began the turn (so it may have changed files)") to answer one question: *is it safe to send again?* Whether the turn began is the wrong test for that.
3. **Plugin fixes reach a session only when someone re-runs `cafe claude install`.** Claude Code 2.1.353 loads the plugin in place from `<CAFE_HOME>/claude-marketplace/cafe` (`claude plugin install cafe@cafe-local`: "it loads in place from …/claude-marketplace/cafe"). Only `cafe claude install` writes that folder. On this machine it is the 2026-12-02 copy, which lacks the r56 fix (`225e55a`, 2026-12-03) that sends `started`; so the session-host fell back to "the turn began" and said "it had started". An older Claude Code keyed the plugin by version in `~/.claude/plugins/cache/cafe-local/cafe/0.1.0` (here the 2026-11-19 copy that still registers `/cafe`); the version never changes, so that cache is never refreshed either.

## 2. Design

### 2.1 `started: false` is the one strong claim

The field exists to answer *is it safe to send again?* Make the contract asymmetric, in the one place each part lives:

> `started: false` — certainly nothing was done (no action ran). `true` — it may have changed something. Absent — unknown.

Every current setter stays truthful under this contract: they set `true` whenever work could have begun (`retireMemberOrders` on an acked Order, headless `claude -p` once spawned, Codex once a turn exists), and old stored records and older members on other Homes keep meaning what they say. Only the wording of `true` changes, from a claim ("it had started") to a possibility:
- `declineStartedNote` (protocol): `false` → "(nothing was done: send it again or to someone else)"; `true` → "(it may have made changes before it stopped: review the thread before sending it again)".
- Web i18n (zh/en): 没开始 → 没动手 / Nothing done; 开始后停止 → 可能已动手 / May have acted; the follow-ups say the same.
- `engine.ts` and the `order.declined` schema comment state the contract.

New precise `false`: the Claude Code plugin. A `tool.call` hook that only observes: when a main-loop call (`agentId === undefined`) happens while an Order's turn is current, mark the Order `acted` before calling `next(e)`, and return `next(e)` untouched; the early return comes first, since the hook runs in every interactive session. A subagent is started by the main loop's `Agent` call, so it is covered; a call the person denies still counts (safe side). `/done` sends `started: acted`.

`session-host`'s fallback for a body without `started` (an older plugin) stops treating text as proof: `current.started || aborted`.

Codex is left as it is this round: its `true` is truthful under the new wording, and a precise `false` from `thread/turns/list` depends on which item types each Codex version rebuilds (review I3); it needs its own real check first.

### 2.2 The failure carries the session's own words

- Plugin: on `reason: 'error' | 'refusal'`, `/done` keeps `error` (the kind) and sends `text: e.answer`, the turn's final visible text, which for an API error is the message Claude Code showed. For a refusal, `e.refusal.explanation` when the answer is empty.
- `session-host` builds one neutral reason: `its session stopped with an error; it last showed: <text, first 240 chars>`, or `its session stopped with an error (no message; see its terminal)` when there is none. The prefix says it was the member's session, so an asking agent does not try to fix it itself. The real run (§3) checks that `e.answer` carries the message Claude Code showed for an API error; the neutral "last showed" stays right even when it is partial model text before an error.

No new member state ("needs attention"): a failure costs about a second, the reason is now right there, automatic routing already falls back on an unavailable decline, and many errors (overload after retries, context limit) are transient or tied to one question, so marking the member broken would often be wrong.

### 2.3 The daemon keeps the plugin copy current

`refreshClaudePlugin(cafeHome, argv)` in `claude-plugin.ts`:
- does nothing when `<CAFE_HOME>/claude-marketplace/cafe` does not exist (the person never installed the plugin);
- **argv**: keeps the copy's `cafe.json` argv while the files it names exist (so a release, the service's `current/` and a dev checkout sharing one Home do not flip it); writes this process's argv only when it is missing or broken;
- compares the expected files (source `hooks/*`, `plugin.json` with a content-derived version `0.1.0+<sha8>` so a version-keyed cache sees a new version, and `cafe.json`) with the copy, byte for byte; equal → nothing;
- different → replaces each changed file by writing a pid-unique temp file beside it and renaming it over the old one, then removes files the source no longer has. No file is ever half-written and the folder never disappears; a session starting during the update may load one file old and one new, the same as during any upgrade.

`cafe daemon run` calls it once the daemon is running (so the Home's daemon lease is held: one refresher per Home). Upgrading cafe already means restarting the daemon, so the next Claude Code session after an upgrade loads the new plugin. `writeClaudePlugin` (`cafe claude install`) writes through the same function. A failure is logged and never stops the daemon.

Not done: a symlink to the install's `claude-plugin/` (cannot be verified to load without a signed-in interactive session, and marketplace sources must start with `./`); running `claude plugin update` from the daemon (slow, and Claude Code 2.1.353 does not use the cache for a local marketplace); a `cafe doctor` check (one mechanism).

## 3. Tests

- `claude-plugin/tests/register.test.ts`: an error turn sends the session's text and `started: false`; a main-loop tool call before the error gives `started: true`; a subagent's call alone does not mark.
- session-host: the decline reason carries the session's words; an old plugin body without `started` and with error text is not counted as started by its text.
- `declineStartedNote` for `true`/`false`/absent, including a historical `true` record.
- `claude-plugin.ts`: refresh does nothing without a copy; rewrites stale hooks and leaves an equal copy untouched (mtimes unchanged); keeps a working argv; replaces a broken one; two refreshes at once leave a complete copy and no temp files.
- Web i18n parity covers the reworded keys.
- Real run: a Claude Code Barista started with an invalid model name (no tokens spent), asked through `cafe ask`: the asker sees the session's words and "nothing was done".

## Implementation finding (real run)

The real run settled I4: for an API error, `turn.complete`'s `answer` is empty; Claude Code shows the message in the terminal but does not put it there. The plugin therefore also observes `classic.StopFailure` (main loop only), which fires before `turn.complete` and carries Claude Code's class of the error (`model_not_found`, `overloaded`, …) and its text. `/done` sends `kind` with that text, and session-host says whether the class may clear on its own (`rate_limit`, `overloaded`, `server_error`, as Claude Code's types document) or needs someone at the member's terminal. Verified on Claude Code 2.1.353 with `--model no-such-model-161`: the asker read "its session stopped with an API error (model_not_found) that needs someone at its terminal; it last showed: There's an issue with the selected model (no-such-model-161) … Run /model to pick a different model. (nothing was done: send it again or to someone else)". A normal turn that ran `echo hi` still answered.

## Review record

rev.1 → rev.2, independent subagent review, verdict "approve after changes". Adopted:
- C1: `true` cannot be made precise for every setter (acked-only retirement, headless spawn, Codex, stored records, older members); the contract is asymmetric and only the wording of `true` changes.
- C2: corrected §1.3 (the marketplace copy is 2026-12-02 and lacks only `started`; the 11-19 copy is Claude Code's version-keyed cache); the refresh stamps a content-derived version.
- I1: keep a working argv instead of rewriting it at every start.
- I2: refresh after the daemon holds its lease; per-file atomic replace with pid-unique temp names.
- I3: Codex precise `false` deferred until a real check.
- I4: neutral "it last showed" wording; verified by the real run.
- I5, M1, M2, M4 adopted; M3 (doctor check) declined: one mechanism.
