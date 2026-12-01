# Plan — v4-22 agent asker report (r48)

Spec: `docs/specs/v4-22-agent-asker-report.md` (rev.2). TDD per step; one commit per step.

1. **Daemon** (`packages/daemon/src/daemon.ts`)
   - Test first: `tests/agent-asker-report.test.ts` — Agent A asks Agent B; B replies final (Order
     closes), then `order/report` → accepted, `reportedOrderId` set, `order.reported` event; Agent C
     (not a recipient) → `not_a_target`; report while open → `order_open`; A's
     `order/resume-results` includes the report.
   - Drop the `cli:` condition in `peer.on("order/report")`; reword the error.
   - `order/resume-results`: also return `order.reported` of that Order (whole text).
2. **Extension asker side** (`packages/pi-extension/src/index.ts`)
   - Tests in `tests/pi-extension.test.ts` (reuse its fake pi + daemon harness).
   - `describeThreadEvent`: `order.reported` case.
   - `awaitingReports` map (orderId key, 64 cap, 24 h TTL); remember on `order.closed` status `done`
     for asked / wait / collect / delegated Orders (top of `onThreadEvent`, before any deletion).
   - Report branch first in `onThreadEvent`: first report wakes, later ones show only, eventId dedupe.
   - `onConnect`: `resumeOrderResults` for remembered entries; feed only `order.reported`.
3. **Extension front-door side**
   - `Working.startedAt`; `cafe_reply({finalResult})` on an active Agent Order → final reply only;
     ambiguity guard when `lastDelegationWake`'s `wokeAt` > `startedAt`.
   - Tool descriptions without "human".
4. **Playbook** (`packages/protocol/src/index.ts`): "whoever asked you"; wake-turn line; test.
5. Full gate (typecheck, web check/build, `npm test`, `routing:eval`, `test:claude-plugin`),
   independent code review, restart the Root, live re-run of the mon→orch delegation (one paid run,
   authorized for this round) to confirm mon receives the report.
