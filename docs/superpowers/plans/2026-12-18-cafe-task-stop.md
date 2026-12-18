# Plan: durable task stop (#410), first single-Home cohort

Spec: [2026-12-18-cafe-task-stop-design.md](../specs/2026-12-18-cafe-task-stop-design.md) (rev.3; §5 overrides earlier sections). Supersedes the activation plan of 2026-12-17 for this cohort. Each task ends with its related tests green and one commit. Write the failing test first in every task.

Global constraints: no extra commit or write for ordinary Orders (check with `npm run gate:pages`); no new index; the writer floor only with the first stop row; every multi-Host change runs `npm run test:stress`.

## Task 1 — Affiliation (protocol + daemon)

- Protocol: `Order.task?: { threadId, orderId, host }`, `taskProvenance?` on the create request, `ThreadMeta.task` projected like `parentOrderId` (domain/thread-state.ts).
- Daemon: one `affiliate(parent, link)` helper used by `createOrderInner` (after the last routing await, also replacement), `answerClarification`; rules of spec §1 and §5 "Who inherits" (authenticated links only; legacy linked parent → none; trusted only when created locally).
- Tests: delegation, escalation, answer, provenance ask with and without `wasDelivered`, follow-up on a provenance Thread, MCP `parent_order_id` never inherits, replicated `task` ignored, retention of the middle Thread keeps affiliation.

## Task 2 — Stop row, floor and effects

- Store: `task_stops` table (never pruned); first insert raises the writer floor in the same transaction (schema-fence pattern). In-memory stopped set loaded before recovery dispatch.
- `taskAdmits()` in creation, `dispatch()` (recovery, clarification retry). Clear refusal text for answers after stop.
- RPC `task/stop { threadId, orderId, operationId }` with authority (requester credential, creating Agent, local operator) and idempotency; effects: cancel open Orders of the task (bounded open-page pass → in-memory open set per stopped root, updated on close), run again at startup.
- Tests: both commit orders against a child's routing await; normal completion racing stop; kill before effects then restart; predecessor binary refuses the Home only after a stop (use the installed predecessor like tests/schema-fence.test.ts).

## Task 3 — Grants and runtime fence (daemon + Pi/OMP extension)

- Feature `order-start` advertised by daemon and declared by the extension at registration; old peers keep today's path and count as outside the cohort.
- Daemon: per-connection in-memory grants (`order/start` for starts and wakes, fresh grant ID per wake), re-announce on registration, immediate `task/stop` push for a re-announced stopped grant; `order/settled`.
- Extension: `drain()` awaits `order/start` with `draining` held and re-checks after; run registry independent of `current`; wakes queued and injected when idle; refused wakes display-only; per-session stopped roots enforced in `before_agent_start`; grant cleanup on decline/cancel/close; late answers ignored.
- Tests (fake runtime): lost response → no injection and decline settles; same-connection duplicate no re-inject; new connection re-check; wake after stop starts no turn and adds nothing to context; `task/stop` aborts the woken front door; withdrawn message settles; multi-Order wake filters.

## Task 4 — Status and surfaces

- Domain status `Stopping… / Stopped / Stop not confirmed (reason)` from spec §4 and §5 (restart reconnect rule, outside-cohort walk bounded by depth 4, another Home).
- CLI `cafe stop <thread> --order <order>` (`--json` single object); Web **Stop task** on a task still running after its first reply; zh/en copy in plain language. Legacy `cafe cancel` unchanged.
- Tests: status matrix, CLI JSON, Web component.

## Task 5 — Real runtime and gates

- Installed Pi 1.7.0 with a loopback model provider (no paid model): front door delegates, child completes, stop; no new run starts, the running child is aborted, task reads Stopped; restart the daemon mid-task and confirm Stop not confirmed until the worker reconnects.
- `npm test`, typecheck, Web check, `gate:pages`, `test:stress`.
