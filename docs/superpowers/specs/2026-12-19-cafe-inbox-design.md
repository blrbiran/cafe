# `cafe inbox`: the person's own work and the questions waiting for them (#397)

Status: rev.2, 2026-12-19 (Round 157), implemented. One independent review (approve with changes: 0 critical, 5 important, 7 minor); §"Review record" lists what changed. Where the sections below and the record differ, the record wins.

## What the person needs

`cafe inbox` answers two questions: "what is waiting for me" and "what did I start". Today it does
neither reliably:

- It fetches the newest 200 Threads of the whole Home and keeps those whose `from.address` starts
  with `cli@` (`packages/cli/src/groups/core.ts`, `inbox`). On a team Home (ssh1: 788 Threads) the
  person's own Threads fall out of that window after a few busy hours.
- The selection uses a display label. Every CLI ask has a fresh `from.id` (`cli:<ulid>`), and any
  process may call itself `cli`, so the list is neither "mine" nor complete.
- A question a member escalated to the person (a clarification Thread, `needsHuman`) whose parent
  is outside the window is invisible, although the person is the only one who can answer it. The
  parent row says `needs your answer` only if the parent itself is in the window.

## Identity: the owner credential, not a name

The person is already identified exactly. Every human Order stores the digest of the caller's owner
credential (`kv human-owner:<orderId>`, written at creation), and `cafe answer`, `cafe cancel` and
`cafe stop` authorize with it. The credential is one per surface instance: one CLI key per Home
(`order-owner.key`), one per browser (Web `localStorage`), one MCP key per Home. So "mine" means
"Orders this surface created", which is what the CLI user means.

The inbox therefore selects by the caller's owner credential, sent the way the CLI already sends it
for cancel and stop (`x-cafe-order-owner`). `--as <name>` stays as a display filter on the result;
it no longer decides what is mine.

## Design

### Two candidate sets, each a small partial index

Both follow the `terminal` precedent (store.ts, Round 96): a VIRTUAL generated column (no storage,
cannot drift: computed from `meta`, which only `putThread` writes) and a partial index that holds
only the rows that can match.

- `human` = `from.id` starts with `cli:` (a person's surface: CLI, Web, MCP, connector). Index
  `threads_human_created ON threads(created_at DESC, thread_id DESC) WHERE human = 1`. On a team
  Home most Threads are agent-started, so the index is a small fraction of the table.
- `asks_person` = the row is a clarification still on its first turn (`clarification.orderId`
  present and `turns = 1`). Index `threads_questions ON threads(created_at DESC, thread_id DESC)
  WHERE asks_person = 1`. An answered question has `turns > 1` and leaves the index on that write.

Both columns guard with `json_valid(meta)` so a damaged row can never make an insert or the
one-time `CREATE INDEX` on an old home fail (it is simply not a candidate).

The columns and indexes are added on open, idempotently, exactly like `terminal`: `PRAGMA
table_xinfo` then `ALTER TABLE … ADD COLUMN … VIRTUAL`, `CREATE INDEX IF NOT EXISTS`. No schema
version, no data migration, no new table, no protocol change. An older release opening the home
ignores the columns (every write names its columns).

### One query per part

`Store.threads.ownedBy(digest, limit, before?)`:

```sql
SELECT t.meta FROM threads t INDEXED BY threads_human_created
JOIN kv k ON k.key = 'human-owner:' || json_extract(t.meta, '$.orderId')
WHERE t.human = 1 AND k.value = ?            -- JSON.stringify(digest), as setKv stores it
  AND (t.created_at, t.thread_id) < (?, ?)   -- keyset cursor, only when paging
ORDER BY t.created_at DESC, t.thread_id DESC LIMIT ?
```

Cost per page: the human rows walked until `limit` matches, each with one primary-key read of `kv`.
The `INDEXED BY` pins the plan (a test asserts it with `EXPLAIN QUERY PLAN`).

The owner of a Thread is the owner of its current Order (`meta.orderId`), so a follow-up by another
surface moves the Thread to that surface's inbox. That is the same rule `cafe cancel` applies.

`Store.threads.questionCandidates(limit)`: `SELECT meta FROM threads INDEXED BY threads_questions
WHERE asks_person = 1 ORDER BY created_at DESC, thread_id DESC LIMIT ?`.

### One rule for "this person can answer this question"

`answerClarification` today checks, in order: the parent was not deleted here; the linked parent
exists and was created on this Host; its `human-owner` digest equals the caller's; the asker was
delivered the parent; the task admits it; the parent is not cancelled. `projectTaskMetas` counts
`openQuestions` with a second predicate (`openQuestion`: task admits, parent on this Host, state
`awaiting`) that has no owner part.

A new daemon method `questionFor(child, digest)` returns the parent when the person holding
`digest` can answer `child` now: `clarificationState(child).state === "awaiting"` (which already
covers answered, expired, parent deleted and parent cancelled) and the parent is local and owned by
`digest`. `answerClarification` keeps its specific error messages but takes the owner part from the
same helper, so selection and authorization cannot diverge.

### The endpoint

`GET /api/inbox?limit=&before=&beforeId=` with `x-cafe-order-owner` (required; `401
caller_identity_required` without it, like the other owner routes). Response:

```ts
{
  questions: Array<{ parent: ThreadMeta; question: ThreadMeta }>; // newest first, only on the first page
  questionsPartial?: true;   // more than the candidate bound were scanned without filling the list
  threads: ThreadMeta[];     // projected (projectTaskMetas), newest first
  hasMore: boolean;
  nextCursor?: { before: number; beforeId: string };
}
```

Questions come first because they block work; they are not paged (the bound is 50 answerable ones
from at most 500 candidates, far above any real backlog; `questionsPartial` says when the bound was
hit instead of pretending completeness). Threads are paged by keyset.

### The CLI

```
$ cafe inbox
needs your answer (1)
  15:32  [01MA…] fix the login bug — dev asks: should the token expire after 1 h or 24 h?
         answer: cafe answer 01MA4X… 01MA4Y… '<answer>'
your conversations
  done      15:30  fix the login bug  → dev  (01MA4X…)
  ...
more: cafe inbox --before 1734600000000:01MA…
```

- `--as <name>` filters both parts by the customer name (the question's parent), on the daemon.
- `--limit`, `--before <cursor>` page the conversations.
- `--json` prints the endpoint's object (the old shape was a bare array; nothing in the repo reads
  it, and the guides only name the command).
- Talking to an older daemon (404 on `/api/inbox`): fall back to today's behaviour and say on stderr
  that the list is the newest 200 only.

## Measured (node:sqlite, 20,000 Threads with 1.5 KB `meta`, 1 in 40 human, half of those mine)

- Adding both columns and indexes to the existing table: 49 ms once (a row with invalid JSON is
  skipped, and a later insert of invalid JSON still succeeds).
- Plan: `SCAN t USING INDEX threads_human_created` + `SEARCH k USING INDEX sqlite_autoindex_kv_1`.
- A 50-row page of the caller's Threads: 0.17 ms. The question candidates: 0.01 ms.
- A `meta` update: 1.0 µs → 4.5 µs (index maintenance evaluates the two expressions). `putThread`
  costs about 4.4 ms (Round 91), so the write path grows by under 0.1%.
- Today's client-side approach without an index, for comparison: 2.4 ms when 1 in 50 rows match,
  21 ms at 1 in 5,000, 52 ms at 100,000 rows — and it reads only the newest 200, so it is wrong.

## Not in scope (ledger #397 narrowed, owner decision Round 157)

- A receipt from the destination Home after it commits an answer, and saving an answer while that
  Home is offline. Both add a second delivery state machine for little gain: when the Home is back,
  the question is at the top of the inbox and the person answers then.
- The Web: it keeps its Feed and the parent rows' `needs your answer`. It can use `/api/inbox` with
  its own key later.
- Questions held on another Home (the parent lives elsewhere): only the parent's Home can answer
  them, so only that Home's inbox lists them. Unchanged.

## Tests

1. Store: `ownedBy` returns only Threads whose current Order's owner digest matches, newest first,
   keyset pages without gaps or repeats at equal `created_at`; agent-started and other-owner rows
   are skipped; `EXPLAIN QUERY PLAN` uses `threads_human_created`.
2. Old home: a store without the column gains it and the index on first use of the inbox (not on
   open; see the review record, M5); a row with invalid JSON in `meta` does not break the index build
   or a later insert.
3. Daemon: a clarification escalated to the person whose parent is older than 300 other Threads is
   listed first with the exact `cafe answer` pair; after `cafe answer` it leaves the list; a question
   whose parent another owner key created is not listed; a cancelled parent's question is not listed.
4. CLI: `cafe inbox` text and `--json` on a Home with 250 newer agent Threads; `--as` filters on the
   daemon (pages and counts stay true); an older daemon (404) gets "restart it", no fallback (M6).
5. Reverse check: with `questionFor`'s owner part removed, test 3's other-owner case fails.

## Review record (rev.1 → rev.2)

- **I1 owner key.** `human-owner` is written only for a human Order; a Notice turn carries only
  `cancel-owner`, and `cafe cancel` checks `cancel-owner ?? human-owner`. The owner of an Order is now
  one SQL definition, `orderOwnerSql` (packages/daemon/src/store/threads.ts), used by the inbox walk
  and by `Store.orderOwnerDigest`, which `ownsCancellation` (cancel and stop) calls.
- **I2 no `asks_person` column.** `Store.pendingQuestionIds()` already keeps exactly that set in
  memory (seeded at start, maintained by `putThread`) and serves the task statuses. The inbox iterates
  it; the second column, its index, the candidate bound and `questionsPartial` are gone.
- **I3 one predicate.** `answerableQuestion(meta, digest?)` (daemon) = `clarificationOwner` (local
  human parent, owner digest, asker delivered) + task not stopped + `clarificationState` awaiting.
  `answerClarification` takes its owner check from `clarificationOwner`; `openQuestions` counts with
  `answerableQuestion` without a digest. A list can no longer offer a question its reader is refused.
- **I4 a question not yet here.** Questions are delivered straight to the requester's Home (Round 149,
  `parentHost` routing hint); the Root's `questionIds` self-heal remains for old publishers and is
  triggered by projecting the inbox page's parents. A question of an older parent that missed both
  shows after the self-heal of a view that projects its parent. Accepted; not a new mechanism.
- **I5 transport.** `GET /api/inbox` requires loopback or HTTPS, like every owner route.
- **M1 inclusion.** `human` is the first turn's party; ownership is the current Order's. The inbox is
  "Threads a person's surface started, whose current turn this client owns". A person's follow-up on
  an agent-started Thread is not listed (rare; `cafe threads` shows it).
- **M2 bounded walk.** `ownedBy` walks at most 5,000 human rows per call (a Root holds every Host's).
  Fewer matches than asked and a longer history: `partial: true` with `nextCursor` to continue.
  Measured on 20,000 human rows: 0.13 ms when every row matches, 4.8 ms at 1 in 50, 9 ms at the bound.
- **M3 `--as`.** One meaning: the customer name, applied to Threads and to a question's parent. No
  default (the old default `cli` hid Threads asked under another name).
- **M4 keys per surface.** The CLI lists what its own key owns. MCP-started Threads use another key,
  and `cafe answer` could not answer their questions, so listing them would offer refusals. An agent
  that shells out to `cafe ask` on the same Home shares the CLI key: its Threads count as the CLI's.
- **M5 migration.** Not a ladder step: steps raise the writer floor (13/14 are fences), which would
  refuse a rollback for an index only reads need. The column and index are ensured on first use,
  idempotently, like the `STATE_MAPS` tables; nothing copies or rebuilds `threads`.
- **M6 older daemon.** No fallback to the 200-row window: the CLI says the daemon is older and to
  restart it.
- **M7 JSON.** `--json` is the view object; nothing in the repo read the old array.

Paging uses the CLI's existing convention: an opaque `nextCursor` (`<createdAt>:<threadId>`) and
`--cursor`, as `cafe channel threads` does; `--limit` defaults to 30.
