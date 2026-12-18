# Stop a whole task: affiliation on the Order, one start check (#410)

Status: rev.3, implemented in Round 150 (plan Tasks 1–5) after an independent code review; real check: `node scripts/task-stop-e2e.ts` (installed Pi + local scripted model). Known limits of the implementation: (Round 151: a wake about several Orders now carries only the granted ones; cross-Home stop is in the [cross-Home design](2026-12-18-cafe-cross-home-stop-and-withdrawal-design.md)); a terminal Order joined only by provenance is not walked for "who was involved" (its open copies are); legacy (untagged) work is reached by the parent cascade only. Originally rev.3, 2026-12-18 (Round 149), ready for a plan. Two independent reviews: rev.1 approve with changes (1 critical, 7 important), rev.2 approve with changes (1 critical, 5 important); all addressed below, and §5 records the rev.2 corrections that override earlier sections where they differ. It keeps the user contract and acceptance of the [team task handoff and stop design](2026-12-17-cafe-team-task-control-design.md) and the [work admission design](2026-12-17-cafe-work-admission-design.md), and replaces their mechanism for the first cohort (one non-federated Home). Cross-Home transfer stays as specified there, after this cohort.

## What the person needs

A front door replied ("delegated to dev and tester"), and the work goes on. The person wants one **Stop task** that ends all of it: nothing new starts, running work is interrupted, and the screen says honestly **Stopping…**, **Stopped**, or **Stop not confirmed**. Today `cafe cancel` on the front-door Order returns `stale_order` with per-child commands, and a child completing can wake the front door to start more work.

## Why the previous mechanism is heavy

The earlier plan derives "which task does this Order belong to" from parent links, which retention can cut, so it needs retained lineage tables, per-ancestor evidence and lookup budgets, and durable start permits. Most of that cost comes from one missing fact: an Order does not say which task it belongs to.

## Design

### 1. Task affiliation is written on the Order

A linked Order carries `task: { threadId, orderId, host }`. One daemon helper, `affiliate(parent)`, computes it and every local creation site calls it (`createOrderInner` after its last routing await, `answerClarification`, `retryFailedClarification`):

- a parent with `task` passes it on;
- an **unlinked** parent (an ordinary Order) becomes the root: its own pair and creator Home;
- a **linked parent without `task`** (created by an older release, or before upgrade) gives nothing: the child stays legacy. A legacy middle never becomes a root, so a stop of the real root is never silently attributed elsewhere.

Agent asks made while working an Order are affiliated too: the Pi/OMP extension sends its active Order as provenance with every `cafe_ask`, and the daemon stamps `task` only if that authenticated Agent was delivered that parent (the existing `wasDelivered` check). A shell `cafe ask` without `--delegate` from inside a worker carries no parent and is a documented residual.

The field is trusted only on Orders this Home created (local event origin and `task.host` is this Home); a replicated `order.created` cannot pin someone else's task.

No index or schema column: finding a task's open Orders filters the open-Thread pages (already bounded and used by recovery and retention) by `task`, and happens only at stop and at startup.

### 2. Stop is one durable fact on the task's Home

`task_stops(root_thread_id, root_order_id, requested_at, requested_by, operation_id)`, never pruned (one small row per stopped task). `cafe stop <thread> --order <order>` and the Web button are accepted from the root's original requester credential, the registered Agent that created the root, or the local operator; idempotent by operation ID. Stop is accepted for any root regardless of state; an already terminal task keeps showing its actual result.

The first stop row and the schema writer floor commit in one transaction: a predecessor release refuses to open a Home that has ever stopped a task. Before any stop, a predecessor can at worst drop `task` from rows it rewrites or create untagged children; both are covered by the legacy rule above and by the delivery-based definition of Stopped below.

Effects run after commit, and at startup with one pass (open Orders whose task is in the stopped set) before recovery may dispatch: cancel each open Order of the task through the existing cancellation path, and send `task/stop { root }` to every managed session that holds an unsettled grant for the task.

### 3. One admission rule, read-only, used wherever work starts

`taskAdmits(order)` checks an in-memory set of stopped roots loaded from `task_stops` before recovery runs. It adds no write. The daemon consults it in creation, `dispatch()` (all dispatch paths, including recovery and clarification retries), and grants:

- **Start grant.** A managed Pi/OMP extension (registered with the `order-start` tool feature, against a daemon that advertises it) calls `order/start { threadId, orderId, assignmentId }` before injecting an Order. The daemon answers from `taskAdmits` and records the grant **in memory for that connection**. A second request on the same connection returns the same answer. A new connection (worker restart, #257 queue recovery) asks again and is re-checked: refused if the task is stopped, otherwise granted again, superseding the dead connection's grant. No answer means no injection; the Order is declined `started: false`, which also settles it.
- **Wake grant.** Every `triggerTurn` the extension would send because of a Cafe event (delegated result, child close, report, collect, handed-back answer, observation) first calls `order/start` with a fresh grant ID and the pair of the event's Order. The daemon resolves that Order's task and answers. A refused wake is displayed without starting a turn.
- The extension keeps a **run registry** independent of `current` and the queue: each grant is recorded when its message is sent, bound to the run that consumes it, and cleared only by that run's settle event (`agent_settled`, or OMP `agent_end` without `willContinue`). Withdrawn or rewritten messages that still start a run stay registered. On re-registration the extension re-announces its unsettled grants.
- **`task/stop { root }`**: the extension aborts the run holding a grant of that task, drops queued task Orders without starting them, and reports each settle.

### 4. What "Stopped" means

Stopped = the stop row is committed, every Order of the task is terminal, no managed connection holds an unsettled grant of the task, and every Order of the task that was delivered to an Agent outside the managed cohort was already terminal when the stop committed. Otherwise the task reads **Stopping…** and, after the bounded wait, **Stop not confirmed** naming the reason (an Agent without the capability, another Home, an open legacy child under a task Order, an unsettled grant on a disconnected session). A missing grant is never read as "not started". Late results stay on their original Order and never turn the task active again.

### 5. Corrections from the rev.2 review (normative)

- **Restart.** Grants are memory only, so after a daemon restart absence proves nothing. Stopped additionally requires that every managed Agent the journal shows was delivered any Order of the task (terminal or not) has re-registered and re-announced its grants since this daemon started; otherwise **Stop not confirmed: <agent> has not reconnected**. A re-announced grant of a stopped root gets `task/stop` at once.
- **Repeat refusal in the extension.** The extension keeps the set of stopped roots for its session; `before_agent_start` aborts any run that would consume a grant of a stopped root, and its queued wake messages for that root are purged. One abort is not the only guard.
- **Outside the cohort.** Any Agent outside the managed cohort that created or was delivered an Order of the task, terminal or not, makes the task at best **Stop not confirmed** (an older extension can still be woken by a child close). Found by the indexed parent-link walk from the root (`listByParentOrder`/`dependencyChildren`), bounded by `MAX_ORDER_DEPTH` (4); the same walk finds open untagged linked children.
- **Wake delivery.** A refused wake is display-only (adds nothing to model context: OMP `nextTurn`, the equivalent display path on Pi). A granted wake is queued in the extension and injected only when idle, like an Order through `drain()`, so each wake starts its own run and `task/stop` never aborts another task's run. A wake covering several Orders (collect, observer) asks per Order and filters out entries of stopped tasks rather than refusing the whole wake.
- **Provenance field.** Agent asks do not reuse `parentOrderId` (it changes depth, routing chain, `defer` and channel suggestions). They send a separate `taskProvenance: { threadId, orderId }` used only by `affiliate()`, accepted only with `wasDelivered` proof for the authenticated Agent, and also on `threadId` follow-ups.
- **Who inherits.** `task` passes only on authenticated links: `parentThreadId`-linked delegation, escalation, clarification answer, or proven Agent provenance. A provenance-only `parentOrderId` from MCP, a person or a Connector never inherits `task` and is never a legacy middle.
- **Grant cleanup.** A grant without a run is cleared when its Order is declined `started: false`, cancelled or closed before injection; an `order/start` answer that arrives after the extension declined is ignored. `drain()` holds `draining` across the awaited `order/start`, re-checks `current`, idleness, dialogs and the cancelled set afterwards, and arms the watchdog before the request.
- **Status reads.** Stop and startup build an in-memory set of open Orders per stopped root (one bounded open-page pass; `ThreadMeta` projects `task`) and keep it current on close events; status polling never rescans.
- **Cohort boundary.** Agents connected to the root's own daemon. Orders delivered over a Host link read "another Home: not confirmed"; replicated `task` is not trusted, so remote children are legacy.
- **Answers after stop.** A clarification answered after the stop is refused with "this task was stopped", not a generic error.

## Cost

Linked Orders carry about 100 bytes more; ordinary Orders nothing. No extra commit or write per Order: grants are memory only, and only the stop itself is durable. `order/start` is one round trip per start and per wake of a managed worker.

## Residuals

A shell `cafe ask` without `--delegate` from inside a worker is outside the task. Aborting a run does not prove that a child process started by a tool has died. Cross-Home task control waits for the handoff design.

## Verification

- Affiliation through delegation, escalation, answer, retried answer and provenance asks; legacy linked parent yields no task; a forged remote `task` is ignored.
- Every admission site refuses after stop, in both commit orders with a child's routing await; normal completion racing stop.
- Durability: stop committed, daemon killed before effects, restart finishes the cancellations; predecessor binary refuses the Home after a stop and opens it before any stop.
- Runtime (fake extension and real Pi): lost `order/start` response does not inject; same-connection duplicate does not re-inject; a recovered Order on a new connection is granted when not stopped and refused when stopped; a wake after stop starts no turn; `task/stop` aborts the woken front door; withdrawn messages settle.
- Installed Pi 1.7.0 with a loopback model provider (no paid model): front door delegates, child completes, stop; no new run starts, the running child is aborted, the task reads Stopped.
- Gates: write-page gate unchanged for ordinary Orders; multi-Host stress.
