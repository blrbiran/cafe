# Plan: `cafe inbox` (#397), after spec rev.2

Spec: [2026-12-19-cafe-inbox-design.md](../specs/2026-12-19-cafe-inbox-design.md) (rev.2, review record at the end).
Each task was done test first; all landed in Round 157.

1. **Owner rule in one place.** `orderOwnerSql(orderId)` in `packages/daemon/src/store/threads.ts`
   (`cancel-owner ?? human-owner`); `Store.orderOwnerDigest` uses it; `Daemon.ownsCancellation`
   (cancel, stop) calls that. Test: `tests/inbox-store.test.ts` (a Notice turn owned by its cancel key).
2. **Owner walk.** `ThreadRows.ensureHumanIndex()` (VIRTUAL `human` column + partial index
   `threads_human_created`, on first use, `json_valid` guarded) and `ThreadRows.ownedBy(digest, limit,
   cursor, scan = 5000)` returning `{ threads, next?, partial? }`. Tests: keyset paging at equal
   `created_at`, other owners and legacy rows skipped, bounded walk with `partial`, old home and a
   damaged row, plan uses the index.
3. **One question predicate.** `Daemon.clarificationOwner` (local human parent, owner digest, asker
   delivered) used by `answerClarification`; `Daemon.answerableQuestion(meta, digest?)` adds task
   admission and `clarificationState` awaiting; `openQuestion` (list counts) uses it. Regression: the
   clarification/escalation test files (30 files) stay green.
4. **Daemon view and route.** `Daemon.inbox(ownerKey, { limit, cursor })` → `InboxView`
   (`packages/protocol/src/views.ts`); `GET /api/inbox` (loopback or HTTPS, `x-cafe-order-owner`,
   opaque `cursor`). `tests/api-routes.test.ts` lists the route.
5. **CLI.** `cafe inbox [--as] [--limit] [--cursor]`: "needs your answer (n)" with `cafe answer`
   commands, then "your conversations"; `--json` is the view; an older daemon gets "restart it".
   `skills/cafe/SKILL.md` line updated.
6. **End-to-end test.** `tests/inbox.test.ts`: a question and its parent buried under 250 newer
   Threads are listed; another owner's are not; 401 without a credential; CLI text and JSON; answered
   question leaves. Reverse check: without the owner comparison the test fails (two questions listed).
