# v4-17 — Conversations: participant filter and an explicit default route (#255, #119)

Status: draft for independent review. Not implemented yet.

## 1. Problem

Two gaps in the Conversations (Feed) page:

1. **No participant dimension.** `Filter` is a closed status enum (`route.ts:3`) and `GET
   /api/threads` accepts only `limit/before/beforeId/status/channel/parent` (`server.ts:816`).
   There is no way to ask "which conversations did `dev` take part in", and the Web only filters
   the ~200 Threads it already loaded.
2. **No canonical URL.** Opening `http://127.0.0.1:4777/` leaves `location.hash` empty; the page
   shows Conversations only because `parseRoute()` falls through to a default branch that also
   serves unknown routes. Refresh, bookmark and share cannot express "I am looking at this filter
   on this channel", and the first "navigate to another page" has no hash entry to go back to.

#119 is the channel half of the same route work and is fixed for Feed/Thread, but the sidebar's
page links still drop the workspace channel when the page has no channel of its own.

**Which channel a page shows (#119 criterion 1, round 47).** The rail's channel is the workspace
context for every list page (Feed, Agents, Teams, Network, Live) and lives in the URL
(`?channel=` / `#/channel/<name>/…`), so a refresh keeps it. A Thread page is different by design:
a Thread belongs to exactly one channel, so `#/threads/<id>` shows **that Thread's** channel (the
`#<channel>` link in its summary, which leads back to that channel's Feed), whatever the rail had
selected before. Opening a Thread from another channel (search, a link) therefore moves the rail to
the Thread's channel; it is not a bug that the rail "changed".

## 2. Decision (user, 2026-11-30)

- Do the participant filter, with the agent shown as `duty · team` — never `dev#1@host`.
- Make the default route explicit.
- Member addresses stay hidden in the Web; the CLI keeps direct addressing (#126).

## 3. Design

### 3.1 Canonical route

- Empty hash or `/` → replace with `#/` and render the Feed at `filter=all, channel=<default>`.
  Use `history.replaceState` so the first entry is correct without adding a history step.
- `parseRoute("")` keeps returning the Feed (so a pre-hydration render is unchanged), but the app
  canonicalises on mount. Unknown hashes still fall back to the Feed.
- `#/threads?agent=<id>` is a new valid shape: the Feed with `agent` set. `hashFor(parseRoute(h))
  === h` must hold for every route, including `agent` and `channel`.

### 3.2 Participant projection

`ThreadMeta` gains an optional, derived `participants: string[]` — the union of `from.id`,
`targets[]`, `replies[].agentId` and `declines[].agentId`. It is computed in `summaryMeta`
(`daemon.ts`), the same place replies are clipped, so it costs one pass over data already in
hand and is not journaled.

### 3.3 Filtering

- Client-side first: the Feed filters loaded Threads by `participants.includes(agent)`.
  When `agent` is set, the page states "filtering the loaded N conversations" unless the daemon
  answered a server-side query (below).
- Server-side: `GET /api/threads?agent=<agentId>` restricts to Threads whose derived participant
  set contains the id. The store keeps a small `thread_participants(thread_id, agent_id)` table
  written whenever a Thread's projection changes (same transaction as `putThread`), so the query
  is an indexed join, not a scan. Absent table (old DB) → the daemon falls back to the client-side
  window and reports `participantsFilter: "window"`.

### 3.4 UI

- A removable chip `agent: developer · teamlab` sits with the channel/filter chips; removing it
  drops `agent` from the URL.
- The sidebar agent row (#253) still opens its menu on right-click/Shift+F10, and now also offers
  "Show conversations" which navigates to `#/threads?agent=<id>`. No left-click navigation promise
  is added to the row itself.
- Sidebar page links carry the workspace channel via `withChannel` (the #119 remainder).

## 4. Tests

- `route.ts`: `hashFor(parseRoute(x)) === x` round-trips for `agent`, `channel`, `filter` combos;
  empty hash canonicalises to `#/`; an unknown hash still renders the Feed.
- `summaryMeta`: `participants` is the deduplicated union and survives reply clipping.
- store: the participant index is written with `putThread` and removed with the Thread; a query
  returns only matching Threads, including one that only *declined*.
- HTTP: `/api/threads?agent=` returns the same set as a client-side filter over the same window.
- Web: chip renders `duty · team`; removing it restores the unfiltered list and drops `agent` from
  the URL; regression: existing status × channel filters still work.

## 5. Out of scope

- Multi-select agents (one id at a time; a repeated parameter is a later extension).
- Full-history participant search when the daemon has no index (the UI states the window instead).

## 5a. Review outcome (independent review, 2026-11-30)

The review's central finding was right and changed the design:

- **Participation is not readable from `ThreadMeta`.** `replies`/`declines` describe the latest
  Order only (they reset on a follow-up) and are capped before the summary. A union over current
  metadata would miss earlier turns. The index is therefore rebuilt from each Thread's journal
  (every turn's asker plus who replied/reported/declined in that turn), and a one-time resumable
  backfill indexes history that predates this release.
- **A routed target is not a participant.** `targets` includes Agents that never answered; the
  index counts only replies, reports and declines (the issue's "initiated or replied, including
  decline"). This matches the chosen product rule.
- **The round-trip invariant was over-stated.** `hashFor(parseRoute(h)) === h` never held for
  legacy spellings (`#/feed/channel/x`, `#/channel/x/agents`, explicit defaults). The test asserts
  exact round-tripping only for shapes `hashFor` emits, and semantic canonicalisation for legacy
  input.
- **`replaceState` does not fire `hashchange`.** The canonical landing redirect runs on mount; it
  only rewrites an empty/bare hash and keeps `history.state`, pathname and search, so a deep link
  is untouched. Because empty and `#/` both parse to the same Feed, no visible route change is
  needed.
- **Transaction safety.** `putThread` may be called inside `saveFollowupProjection`'s transaction,
  so the participant write is plain statements (never a nested `BEGIN`), and the backfill opens its
  own bounded transactions.
- **Unfiltered contracts preserved.** `GET /api/threads` still returns a plain array; `agent` is an
  additional optional parameter. An older daemon ignores it and returns the unfiltered window,
  which the Feed still filters client-side (and labels as a window).

## 6. Open questions for the reviewer

1. Is a new SQLite table the right cost, or should `agent` reuse the existing `search_index`?
2. Should `participants` be on the replicated `ThreadMeta`, or only on list responses? A replicated
   set goes stale the same way `expired` would.
3. Does `history.replaceState` on mount break the back button for anyone who deep-links straight to
   `#/threads/<id>`?