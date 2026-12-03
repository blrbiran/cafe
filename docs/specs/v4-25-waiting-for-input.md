# v4-25: a member waiting at a dialog says so, and a cancel tells the truth (r52, #293 b/c)

Status: **rev.2** (2026-12-02). An independent review approved rev.1 with changes; every finding is folded in below (two
blockers: the digest cursor, and the status semantics). #293 (a) and (d) shipped in r52 without a spec:
- (a) a headless dialog is answered as cancelled;
- (d) Agent state survives a daemon restart.

This spec covers the rest. The Web part waits for a prototype to be approved (§4 rule: "prototype and get
approval before UI changes"). Everything else may ship first.

## 1. What breaks after r52

- **TUI members only.** A pi/omp TUI member that opens a dialog (`ask_user_question` → `ctx.ui.select`, or
  a slash command) waits for the person at that terminal.
  - cafe shows `busy` with heartbeats, exactly like real work.
  - The front door, the observer and a person asking from elsewhere cannot tell "waiting for an answer"
    from "working". Ledger r75: 18 minutes, and the digest line was identical to a normal `working`.
- **Cancel does not free it.** `cafe cancel` closes the Order, but the dialog stays open: the tool gives
  `ui.select` no abort signal. The next Order queues behind the dialog with no bound except the daemon's
  deadlines.
- **Headless is no longer affected.** The supervisor answers every dialog as cancelled (r52).

## 2. Facts checked (r52, no model calls)

- **pi emits the events.** pi 1.7.0 (installed) and 1.5.2 (pinned in this repo) both emit
  `ui_prompt_start {kind, title?}` and `ui_prompt_end` around dialogs.
  - `kind` is one of `select | confirm | input | editor | custom`. `title` is optional, and `custom` has none.
  - Nested or concurrent prompts produce **one** start/end pair that carries the outer title
    (`runner.js:369-385`).
  - Verified with a throwaway extension in RPC mode. Tests rely on the pinned 1.5.2 event shape.
  - `setUIContext` wraps every UI context, headless included: the supervisor's cancelled dialogs emit the
    pair too.
- **omp 19.4.1 emits neither event** (same probe), so there is no reliable signal on omp TUI.
- **This is not an "online but unresponsive" state.** §4 forbids adding one. A dialog is not a guess about
  responsiveness: the session itself reports it, so it is a fact, like `busy`. It is **never derived from
  silence or timers**. `AgentStatus` is unchanged, and the no-ack probe still skips `busy` exactly as today.

## 3. Proposal

1. **Record it, do not infer it (extension).**
   - The extension keeps `dialog: {kind, title?, since} | undefined`.
   - It sets the field on `ui_prompt_start` and clears it on `ui_prompt_end`, **only when
     `ctx.hasUI && ctx.mode === "tui"`**. Headless dialogs are cancelled at once and must not cost status traffic.
   - `title` is clipped once in the extension to 120 characters (it is untrusted model text). Every view
     renders it quoted.
   - The same field carries `threadId`/`orderId` **only when `current?.seen`**, meaning the dialog is inside
     that Order's run. Otherwise the dialog belongs to the Agent only, and no Thread is blamed.
2. **Status semantics (protocol, client, daemon).**
   - `agent/status` gains an optional `waitingFor`. `CafeClient` keeps `lastWaitingFor` and sends it on
     **every** `agent/status`; a missing field means cleared. Old clients never set it, so they stay correct.
   - The daemon validates the field: `kind` from the enum, `title` ≤ 120 characters, `since` a number.
   - The daemon publishes when **either** `status` or `waitingFor` changes, and clears the field when the
     peer closes or the Agent goes offline.
   - The reconnect re-send (r52) also fires when `waitingFor` is set, even if `status` matches.
   - `AgentRecord.waitingFor` is optional.
   - While `dialog` is set, the extension never reports `idle`, and `drain()` treats the session as not
     idle. This covers a dialog opened from a slash command while pi was idle.
3. **Show it in plain words** in `cafe agents`, `cafe team status` and `/api/agents`. Example:
   "dev is waiting for an answer in its terminal: "Pick A or B", since 17:16".
   - The Web agent row and the Thread page follow once the prototype is approved.
4. **A digest section that does not depend on the cursor.**
   - `ChannelDigest` gains `waiting?: [{agentId, address, kind, title?, since, threadId?, orderId?}]`,
     built from the registry at emit time.
   - A digest is sent when `changed` is empty but `waiting` is not.
   - The `(contentActivityAt, threadId)` cursor is untouched: #261 still holds.
5. **Wake the observer once per dialog.**
   - The extension's observer path dedupes by `(agentId, since)` in an `observedWaits` set next to
     `failedOrders`. `observeFailures()` wakes for either list, with the existing failed-Order rules:
     coalesced, at most once per 60 s, and an explicit Order goes first.
   - Ordinary digests stay display-only (r37 #152/#172).
6. **A cancel tells the truth.**
   - The cancel result gains `waiting?: [{address, title?}]`, read from the registry copy of each target,
     so remote and multicast targets are covered.
   - CLI, Web and MCP each render their own sentence. Example: "Order cancelled. dev is still waiting for an
     answer in its terminal ("Pick A or B"); someone must answer or close it there before dev takes new work."
   - We never try to close another extension's dialog.
7. **A queued Order does not wait silently behind a dialog (extension only).** Only the extension holds the
   queue and the dialog fact; a daemon-side decline would be a guess.
   - On `ui_prompt_start`, start one timer. Each queued entry expires at
     `max(arrivedAt, dialog.since) + injectTimeoutMs()` (120 s, the same as ADR-0006).
   - On expiry, the extension stops the heartbeat and calls `decline("<name> is waiting for an answer in its
     terminal: "…"", {unavailable: true})` through `persist`, the same path as the existing 4× decline.
   - The same 1× bound applies to `current && !current.seen` while a dialog is open.
   - `ui_prompt_end` cancels the timer, and the remaining entries drain as today.
   - The Order whose own run opened the dialog (`seen`) is bounded only by the hard cap
     `deadlineHardMs`, because heartbeats keep the idle deadline from firing.
   - **Restart:** a declined Order is closed. A durable queue row for a closed Order must be dropped on
     restart, never redelivered (a test covers this).
8. **Playbook** (shipped in r52): members escalate instead of using dialog tools.

## 4. Limits

- **omp TUI** has no dialog event, so none of the above fires there.
  - Rejected: inferring it from a tool name (provenance is recorded, not inferred).
  - Decision: accept the gap, and ask omp upstream for the event.
- **Mixed versions.** An old daemon drops `waitingFor`: `AgentRecord.parse` strips unknown keys. The feature
  needs the Agent's Host **and** the Root to be upgraded. Otherwise it quietly falls back to plain `busy`,
  which is today's behaviour. This fallback is accepted, so there is no feature gate.
- **Deadlines are unchanged.** A dialog keeps heartbeats; the Order that opened it is bounded by
  `deadlineHardMs`. Being visible is what lets a person or the front door act.
- **No automatic answer for TUI.** A person sits there by definition.

## 5. Acceptance (no paid model calls; `tests/pi-extension.test.ts` already fakes pi events)

1. A TUI member fires `ui_prompt_start` (title "Pick A or B").
   - Within 5 s, `/api/agents` and `cafe team status` show "waiting for an answer … "Pick A or B"".
   - Within one digest interval, the digest carries a `waiting` entry even though no Thread changed.
   - `ui_prompt_end` clears it.
2. The observer wakes once per `(agentId, since)`. Ordinary digests still do not wake it.
3. `cancel` on that Order returns `waiting: [{address, title}]`, and the CLI prints the sentence.
4. A new Order to that member while the dialog is open is declined `unavailable` after `injectTimeoutMs`
   (shortened in tests), with the title in the reason. Without a dialog, a queued Order behaves as today.
5. A dialog while idle (no run): no Order is injected behind it, and no `idle` is reported.
6. A reconnect while the dialog is open re-sends `waitingFor`.
7. Headless (`hasUI` false): start/end produce no `agent/status` traffic.
8. Regression:
   - a long ordinary run shows plain `busy`;
   - old clients without `waitingFor` are unchanged;
   - r52 (a) and (d) are unchanged.

## 6. Current acceptance for Pi and OMP (#293)

Round 58 added waiting-state reporting for OMP's built-in `ask` in a TUI via tool start and end events. This is the known tool exception to the host-event rule in §4. In Pi, prompt events still establish waiting. For an untitled custom prompt, the extension can label it with the name of the single running tool when one is known.

- **Headless Pi and OMP.** Trigger a blocking RPC dialog in an isolated member. The supervisor answers it as cancelled. Check that the same member processes a subsequent Order and that ordinary long Orders keep their existing deadline behavior.
- **Abortable terminal interaction: OMP's built-in `ask` for the exact Order.** Wait for the prompt to appear in `cafe team status` and the digest. Cancel the Order and leave the keyboard alone. The Order closes as cancelled, the waiting state clears, and the member replies to a new Order within 60 seconds. In the snapshot before the host abort takes effect, keep the waiting observation but omit the manual-action instruction when the wait's kind is `ask` and its Thread and Order IDs both match. CLI and MCP read the daemon's optional `omitTerminalActionHint` flag; Web applies the same predicate to its live projection. This does not acknowledge that the runtime closed the prompt. An unbound ask or one belonging to another Order must not receive that exception, including when both Orders share a Thread. Check the hands-off recovery in the OMP retest.
- **Pi third-party prompt that requires terminal input.** Cancel the Order while the prompt is open. The requester sees that the Order is cancelled, which member is still waiting and that someone must answer or close the prompt at that terminal. A new Order remains visibly queued while the prompt is open, or is declined as unavailable at the existing queue deadline. Close the prompt manually and confirm that the same member actually replies to a subsequent Order. An `idle` status alone is insufficient evidence of recovery.

## 7. Cost

- **Protocol:** one optional field each on `agent/status`, `AgentRecord`, `ChannelDigest` (`waiting`) and the
  cancel result.
- **Extension:** two listeners, a dialog variable, one timer, and one decline path.
- **Daemon:** validation, publishing on change, and a registry-built digest section.
- **CLI:** rendering.
- **Web:** after the prototype.
- No new state machine.
