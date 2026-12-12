# Cafe busy Thread notice implementation plan

> Historical draft. The Round 120 design review restored idle Notice Order behavior and moved the candidate storage boundary to schema 14. Revise this plan against the updated spec, including the busy/idle race and replication-gap cases, before implementing.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal** — Let the original requester append an exact, durable notice and offer it to an eligible active run without creating a turn.

**Architecture** — The owner appends one `thread.notice` and its private retry key in a single committed journal unit. Replicas verify origin and predecessor order and display the note. The owner can make one bounded offer through the registered local runtime connection after commit.

**Tech stack** — TypeScript, Zod, Node SQLite, existing Cafe RPC and Vitest.

**Spec** — [Cafe busy Thread notice](../specs/2026-12-12-cafe-busy-thread-notice-design.md)

## Global constraints

- Protocol 8 and schema 13 are candidate values on the current baseline. Rebase them if necessary. Keep the rollout pending until the coordinated boundary is explicitly approved. The isolation rollout supplies no version approval.
- The exact notice operation takes a caller ULID key and 1–2,000 characters of nonblank text. The server mints a separate event ULID. The limit is 64 committed notices per exact Order, eight staged notes and 8,000 total characters per run, and a 750 ms live offer wait.
- Restrict mutation and live receiving to the respective loopback transports. Client preflight and write use `redirect: "error"`. Preserve exact selection and committed owner provenance on every request, including retry.
- Keep Order settlement, ordinary follow-ups, standalone Notice Orders and observer wake behavior out of the new code path. A timed-out offer is unconfirmed. No offer on replay, retry or reconnect.

## Review focus

- An identical retry after closure and drain must still authorize against the original committed owner and return the same event (Task 1).
- A replica that sees terminal evidence before a same-millisecond notice must use origin sequence while a missing predecessor stays staged (Task 1).
- A stale socket may still respond while a new session or Order starts. It cannot stage into another run or turn its acknowledgment into confirmed staging (Task 2).
- An explicit loopback endpoint pointing at a mirror can pass transport checks. It must never see the owner capability on the normal CLI path (Task 3).
- Opening a migrated Home with the older binary must fail before it can append, rescan or publish anything (Task 3).

## Task 1 — Durable append and replicated history

**Files** — `packages/protocol/src/index.ts`, `packages/protocol/src/version.ts`, `packages/daemon/src/store.ts`, `packages/daemon/src/order-facts.ts`, `packages/daemon/src/event-preparation.ts`, `packages/daemon/src/daemon.ts`, `packages/daemon/src/domain/thread-state.ts`. Tests in `tests/thread-notice.test.ts`, `tests/host-event-auth.test.ts`, `tests/schema-ladder.test.ts` and `tests/observer-digest.test.ts`.

**Interfaces** — Add `ThreadNoticeInput` (`noticeKey`, `text`), `ThreadNoticeReceipt` (`threadId`, `orderId`, `eventId`, `live`) and `ThreadNotice` (`type: "thread.notice"`, `text`, optional `previousNoticeEventId`) to the protocol. Use a `live` object with `staged` and `unconfirmed` counts for a new offer, zero counts when unavailable, and `{ existing: true }` for a retry. `Daemon.recordThreadNotice(threadId: string, orderId: string, input: ThreadNoticeInput, ownerKey: string)` returns the committed envelope and an `existing` flag. Task 2 handles live offers. Task 3 wires HTTP and CLI.

- [ ] Add owner tests `commitsOneNoticeWithoutChangingOrder` and `rejectsUnverifiedExactCreation`. Compare committed turn, status, deadline, targets, replies, content activity and prompt history before and after. Deny a valid foreign key, wrong Order/Thread, mirror, unverifiable legacy origin and malformed nested IDs. Allow an original same-key retry on the earlier Order after replace, restart or drain. Refuse a changed-text retry, fresh write during recovery/drain, 65th notice, and fresh write after committed cancel, close or replacement.
- [ ] Add failure and replay tests `receiptAndEventShareCommit` and `ordersNoticesByOwnerSequence`. Abort before commit and after commit before reply. Assert both rows absent or both present, one receipt, one event and a new server ID distinct from the caller key. In authenticated replication deliver close, successor notice and exact creation out of order. Assert staging until creation and predecessor, sequence-based acceptance for a same-millisecond earlier notice, rejection for a later notice and a competing successor, idempotent duplicate, and refusal of forged origin or changed duplicate. Assert no observer digest or content activity movement.
- [ ] Run `npx vitest run tests/thread-notice.test.ts tests/host-event-auth.test.ts tests/schema-ladder.test.ts tests/observer-digest.test.ts --maxWorkers=2`. Expect failures on the new operations before implementation.
- [ ] Add the event and receipt types and the approved version boundary. In `Store` add a migrated `thread_notice_keys` join from `(thread_id, order_id, notice_key)` to `event_id` and `text_hash`, with key cleanup in the existing event pruning/deletion path. Use the existing exact-order event index to find the last notice and existing event ID/origin indexes for keyed lookup and conflicts. Allocate the standard origin/log positions through Store. Open the log before `store.durably`; do the exact committed check, key lookup and append in the durable unit. Keep `consumeRecordedEvent` or equivalent publication outside the unit and avoid creating a Thread metadata update for this event. Reuse `missingOwnerEvidence`, pending-event dependency replay and `orderCloseView`/committed cancellation evidence for receive. Use same-origin sequence for the notice predecessor and terminal checks. An unstaged recoverable gap stalls rather than being counted as consumed. Do not introduce result, summary or observer activity changes.
- [ ] Rerun the focused tests. Require all new and existing cases to pass. In `tests/schema-ladder.test.ts` cover migration from schema 12 and ensure a failure before migration commit cannot leave a usable partially upgraded schema.

## Task 2 — One bounded active-run offer

**Files** — `packages/protocol/src/index.ts`, `packages/protocol/src/client.ts`, `packages/daemon/src/daemon.ts`, `packages/pi-extension/src/cafe.ts`. Tests in `tests/thread-notice.test.ts` and `tests/pi-extension-session.test.ts`.

**Interfaces** — Add `Methods.threadNoticeOffer` (`thread/notice-offer`). Request carries `{ threadId, orderId, assignmentId, eventId, text, from }`; reply is `{ staged: boolean }`. `Daemon.offerThreadNotice(env)` returns `{ staged: number, unconfirmed: number }`. `CafeClient.onThreadNoticeOffer` installs the adapter's synchronous handler and advertises `thread-notice-context-v1` on that connection only. `Working` retains its bound connection generation and per-run FIFO.

- [ ] Add `offersOnlyToTheBoundRegisteredLoopbackPeer`, `doesNotRetryUnconfirmedOffer` and `injectsAtNextContextInTheSameRun`. Check spoofed Agent ID and mismatched assignment, non-loopback registrations, a still-acked queued task, an unrelated or reassigned run, stale generation, dialog, freeze, cancel and an inactive peer. Confirm the accepted offer appears at the next original run context, with the original Order still receiving the final reply. Assert FIFO, duplicate event suppression, the eight-note and 8,000-character caps, no second offer on retry or reconnect, and no additional sendMessage, heartbeat, queue entry or turn. A peer hit by timeout or replacement before reply contributes an unconfirmed result within 750 ms.
- [ ] Run `npx vitest run tests/thread-notice.test.ts tests/pi-extension-session.test.ts --maxWorkers=2`. Expect failures on the new RPC and runtime behavior before implementation.
- [ ] Record trusted loopback and connection generation at handshake/registration. Filter current assignment and connection before offer, start requests in owner commit order, and recheck on response. Bind the client method only on a compatible daemon connection. Stage synchronously into the current seen and active `Working`, using its exact assignment and generation. Inject only through the current `context` hook, composing with existing context rewrites. Clear the FIFO on the invalidation paths in the spec. Observe the 750 ms bound outside the transaction. Do not route through the `OrderHandle` queue.
- [ ] Rerun the two focused suites to green. In isolated installed Pi and OMP sessions, deliver notices between the first model request and the next request in the same run. Check the provider-bound context includes the exact notice, a subsequent normal answer still attaches to the original Order, and no extra run starts. Include a blocked-tool or one-request run to show staging can precede run end without consumption.

## Task 3 — CLI and HTTP integration, deployment checks

**Files** — `packages/daemon/src/server.ts`, `packages/cli/src/groups/orders.ts`, `packages/cli/src/context.ts`, `packages/web/src/pages/Conversation.tsx`, plus version/upgrade guidance as required by the approved release. Tests in `tests/thread-notice.test.ts`, `tests/cli.test.ts`, `tests/versions.test.ts`, `tests/update.test.ts` and `tests/notice-close.test.ts`.

**Interfaces** — Wire `POST /api/threads/:threadId/orders/:orderId/notices` to the Task 1 writer, then Task 2 only on a new receipt. Health exposes endpoint support only on the approved protocol/schema. CLI `--thread --notice` resolves once and takes this route. The existing `--notice` without `--thread` retains `/api/orders`.

- [ ] Add CLI/API cases `appendsToExactBusyOrder`, `doesNotCreateTurnAfterClosure`, `neverSendsOwnerKeyToMirrorOrRedirect` and `rejectsNoticeReplacementFlags`. Assert old daemon or foreign Home refusal before owner key load/write, default no-secret preflight, `owned_elsewhere` from a mirror, and zero downstream request on redirect. Close or replace the selected Order between lookup and submit and assert no new Order. Accept journal success with staging unavailable or unconfirmed and show it plainly in text and JSON. CLI exact history and the Web conversation show the note as a Notice. Existing ordinary follow-up, ordinary replace and standalone Notice exercise their normal path.
- [ ] Run `npx vitest run tests/thread-notice.test.ts tests/cli.test.ts tests/notice-close.test.ts tests/versions.test.ts tests/update.test.ts --maxWorkers=2`. Expect the new entry-point and version cases to fail before wiring.
- [ ] Enforce loopback and owner credential type at ingress. Call `recordThreadNotice` with the exact pair and forward only its committed event to `offerThreadNotice`. Add the early CLI branch before attachments, key loading or replace planning. Use credential-free refusal checks and redirect errors on reads and writes. Add the history renderers and check observer/follow filtering.
- [ ] Rerun Task 3 suites and `npm run typecheck`. Run the existing Web typecheck/build and one full test run before integration. With isolated old/new binaries, test protocol rejection in both Host link directions and for Agent/UI handshakes, same-protocol no-capability durable behavior, and migration followed by refusal from the earlier binary and updater rollback guard. Include a two-Host log catch-up through Root with no false gaps or note loss. Use the accepted protocol/schema release procedure before considering deployment.
