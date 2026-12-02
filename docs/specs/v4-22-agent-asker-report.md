# v4-22 — A delegated result reaches an Agent that asked (r48, D1)

Status: **rev.2 ACCEPTED for implementation (r48)** — rev.1 was reviewed independently (approve with
changes); every finding is folded in below and listed in §7.

## 1. What breaks (live, round 48)

Run B on the live Root, team `teamlab` (orch/dev/rev/mon, all headless pi). The monitor `mon` (an
Agent) asked the front door `orch` about two failed requests. Both times orch delegated, closed its
Order with "I'll pass the result on when it comes back", was woken when the child finished — and the
result never reached mon:

```
pair 1  mon → orch  01M8S7Y28F6MDB59ME0EK44MX2   child orch → rev 01M8S7Y6MFQ2EWV5KF2K8S4482 done
        orch: cafe_reply({ reportThreadId, reportOrderId, text })
          → error "only a recipient of the original human Order can report its result"
pair 2  mon → orch  01M8S81QHHZV1VYPE29W4ZXZJQ   child orch → dev 01M8S81TFYNCNCQAAFKC0PV1TF done
        orch wrote the result as plain text in the wake turn (no tool call): nobody receives it
both    parent status done · taskStatus done · reportedOrderId none
```

mon found this itself and recorded it in its ledger (`teamlab/ledger/ISSUES.md` #1): "orch closed
its Order as done and said it would pass the result on later … but orch never sent either result".

Two gaps stack:

1. **The daemon refuses the report.** `order/report` (`packages/daemon/src/daemon.ts`, handler
   `"order/report"`) requires `order.from.id.startsWith("cli:")`. A report to an Agent asker is
   `not_a_target`. The extension's `cafe_reply({ finalResult: true })` also throws "Only a human Order
   can receive a final task result" when the active Order came from an Agent.
2. **The asker stops listening when its Order closes.** In `packages/pi-extension/src/index.ts`
   `onThreadEvent`, the `asked` entry is deleted on `order.closed`; a later `order.reported` for that
   Thread lands in the `early` buffer and is never shown. So even an accepted report would be lost.

The person-asked path works (round 47 run A, `01M8S78PGCNN5WRC1XRYEFQMGV`: `reportedOrderId` set,
`taskStatus done`) because the CLI keeps waiting for the report (round 45, #120).

## 2. Design

### 2.1 Daemon: a report goes to whoever asked

`order/report` drops the `order.from.id.startsWith("cli:")` condition (today MCP and Discord Orders
are `cli:` with `origin: "agent"` and are already reportable; a registered Agent's Order is not).
Authorization is unchanged and is about the **reporter**: a protected (`agent-proof`) delivered
recipient of that exact Order (`findDelivery(order, agentId, host, true)`), and the Order closed
(`order_open` otherwise). The error text becomes "only a recipient of the original Order can report
its result". The separate **operator** report path keeps its human check unchanged.

`order/resume-results` (the asker's catch-up after a reconnect) also returns `order.reported` events
of that Order, whole text (≤ 12 000 chars by the report contract), so a report sent while the asker
was briefly disconnected is not lost.

Nothing else reads "a report implies a human asker": `taskReported()` keys on `reportedOrderId`; an
agent-origin task never enters `awaiting_report` (round 37/45, unchanged); Web/CLI only render it.

### 2.2 Front door: finishing an Agent's Order

- `cafe_reply({ finalResult: true })` with an **active Order from an Agent** sends that Order's final
  reply (setting `finalSubmission`, so `finish()` does not auto-final again) and **skips the report
  loop** — the final reply is the answer; one wake for the asker, not two.
- **Ambiguity guard.** If a delegated child's close woke this session *after* the active Order
  arrived (`lastDelegationWake`'s `wokeAt` > the active Order's `startedAt`) **and that task belongs to
  another Order** (its `parentOrderId` is not the active Order's), `finalResult` refuses
  and names both choices: report the delegated task with
  `cafe_reply({ reportThreadId, reportOrderId, text })`, or answer the active Order. Before v4-22 this
  case threw; it must not silently finalize the unrelated active Order with a child's result.
- With **no active Order** and a delegation binding, the existing fallback (v4-15 rev.4 §3.4) reports
  to the closed parent; with 2.1 it now works for an Agent parent.
- Tool descriptions and the orchestrator playbook stop saying "human". The playbook adds: "Text you
  write after a delegated task finishes reaches nobody unless you send it with cafe_reply" (pair 2).

### 2.3 Asker: keep listening for a report on an Order it asked

- `awaitingReports: Map<orderId, { threadId; closedAt; woke; seen: Set<eventId> }>` — keyed by
  **orderId** (a follow-up in the same Thread must not shadow an earlier Order), max 64 entries
  (oldest dropped), entries older than 24 h dropped on access.
- **Which closes create an entry:** at the top of `onThreadEvent`, an `order.closed` with status
  `done` for an Order this session asked — whichever path it was on: plain (`asked`), wait mode
  (`onEvent`), `collect: all`, or a delegated child (`delegations`). Not `cancelled`, not `failed`.
- **Report handling runs first** in `onThreadEvent`, before the delegation branch, the `asked` lookup
  and the `early` buffer: an `order.reported` whose `orderId` is in the map is shown; the **first**
  report per Order wakes (`triggerTurn: true`, tier `answer`, v4-21 clip with a `cafe_result`
  pointer); later reports for the same Order are shown without a wake; a repeated `eventId` is
  ignored. The daemon already limits writers to delivered recipients of that Order.
- **Renderer:** `describeThreadEvent` gains an `order.reported` case:
  `☕ Report from <address> on your earlier request (Order <orderId>, threadId <threadId>):` + text.
- **Reconnect:** `onConnect` calls `resumeOrderResults` for every remembered entry (this also
  re-subscribes the new connection) and feeds back only its `order.reported` events (dedupe by id).

## 3. Scope limits (honest)

- **No restart replay.** The map lives in the session; a restarted asker does not wait for reports.
- **Cross-Host `cafe_result`.** `orderResult` catches up remote reports only for `cli:` askers; an
  Agent asker on another Host may need `cafe thread` for the whole report. Not widened here.
- **Projection unchanged.** An Agent-asked task is never `awaiting_report` (§4 round 37/45).
- MCP (`cafe_wait`) and Bridges are unchanged.

## 4. §4 invariants kept

- A report is `order.reported` by a protected recipient of that exact Order, only after it closed.
- One open Order per Thread; the parent closes normally (v4-15 rev.4).
- A person is never a duty (#275): this does not add a way to address a person.

## 5. Tests

- Daemon (`tests/agent-asker-report.test.ts`, new): an Agent asks; the recipient closes, then
  `order/report`s → accepted, `order.reported` on the Thread, `reportedOrderId` set; a non-recipient
  is `not_a_target`; a report while open is `order_open`; `order/resume-results` returns the report.
- Extension (`tests/pi-extension.test.ts`):
  - a report after the asked Order closed wakes once; a second report shows without a wake; a
    duplicate eventId is ignored; a report for an Order never asked does nothing;
  - a follow-up Order open in the same Thread does not drop a report for the earlier Order;
  - wait-mode, collect and delegated-child askers are remembered; a cancelled Order is not;
  - after a reconnect, the report is fetched through `resumeOrderResults`;
  - `cafe_reply({ finalResult: true })` on an active Agent Order sends one final reply and no report;
  - with a delegated child's wake newer than the active Agent Order, `finalResult` refuses and names
    the report call.
- Playbook: "whoever asked you" and the wake-turn line.

## 6. Non-goals

No new durable store, no restart replay, no projection change, no addressing of people.

## 7. Review (rev.1 → rev.2)

Independent review, verdict "approve with changes"; all folded in: (1) reconnect re-subscribes and
`resume-results` returns reports; (2) report check runs before the `asked` lookup, map keyed by
orderId; (3) which closes create an entry is named, cancelled excluded; (4) `describeThreadEvent`
case added; (5) ambiguity guard for an active Agent Order vs a newer delegation wake; (6) the Agent
final skips the report loop (one wake); (7) one wake per Order, later reports shown only;
(8) cross-Host `cafe_result` limit documented. Confirmed by the review: 2.1 opens no new channel (the
same recipient could already put any text in its final reply), subscriptions survive the close, no
§4 decision is broken.

## 8. rev.3 (round 49) — an Agent-asked task waits for its report too

Owner decision 2026-12-02 (r48 open question 1, approved in r49). Live evidence, run C
(`01M8T1S7MKXE8SSTSSS02AHQPC`): the report reached mon, but when orch closed mon's Order the wake said
only "Order closed: done. To follow up … call cafe_ask", so mon sent a follow-up ("your reply closed my
Order as done, but dev hasn't sent any results yet") — a second Order, extra turns on both sides.
mon's own ledger entry (teamlab #1) names the same confusion: "the parent Orders say done before the
delegated work had finished".

The reason §3 kept the projection human-only — an Agent asker could never receive the report — is
gone since rev.2. Changes:

1. **Projection.** `projectTaskStatus` / `projectThreadTaskStatus` drop the `humanParent` condition:
   any asker's task whose agent-created linked work finished without a report is `awaiting_report`.
   Same exits as before (`order.reported`, or a final reply after every child closed); no timer.
   MCP `cafe_wait` already waits on `awaiting_report` within `wait_seconds`.
2. **The close says the work goes on.** `order.closed` gains an optional `linkedOpen`: the Order's
   linked children still open when it closed, **clarifications excluded** (a question back to the
   asker is not work going on), as the closing Host sees them — on a child Host a lower bound;
   omitted when none is seen. The pi/omp renderer says, without a number: "Order O closed: done, but
   delegated work it started is still running. The report will reach you here when it finishes; no
   need to follow up." An older client ignores the field (`z.object` strips unknown keys; only
   `order.created` is compared canonically).
3. **Web.** An Agent-asked `awaiting_report` stays out of "needs attention" (bucket `answered`, as it
   was before rev.3): the Agent is waiting, not the person. The card still says "delegated work
   finished, no report yet". A person-asked one is unchanged (`needs_report`).
4. **MCP.** MCP Orders are `cli:` + `origin: agent` and now enter `awaiting_report`. Once the work has
   finished, `cafe_ask`/`cafe_wait` wait for the report at most 120 s (the CLI's `--report-wait`
   default), then say "the delegated work finished, but its result report is not in yet".
5. **Version skew.** On a child Host the Root's projection wins (`threadTaskStatuses`); an older Root
   still answers `done` for an Agent-asked task until it is upgraded. Accepted.

§3 "Projection unchanged" and §6 "no projection change" are superseded by this section, as is handoff
§4 round 45's "an agent-origin task never enters `awaiting_report`". Independent review ("approve
with changes") folded in: clarifications not counted and no number shown (2), Web bucket (3), MCP
grace (4), version skew (5), §4 update. Tests: projection (agent parent → `awaiting_report`, then
`done` after `order.reported`); daemon close with an open child carries `linkedOpen`; renderer text;
Web bucket; MCP grace.
