# An agent's conversations

Round 198 · issue #569 · owner decisions Q179–Q181

## Problem

A person who picks an agent wants its conversations. On the maintainer's machine all seven agents show none, although five have history.

- A. The sidebar opens an agent without a team in whatever channel is open (#569).
- B. The index of who took part holds agent IDs. An agent that opens a new session gets a new ID, so its earlier conversations are gone from its list.
- C. A conversation given to an agent is not listed until the agent answers. A busy agent's list lacks what it is busy with.
- D. The page filters the 200 loaded conversations; older ones need "Load older", and a hint says so.
- E. "Ask" on the Agents page puts a question to a team member in `#default`, because the page always sends the open channel.
- F. A follow-up resets the turn's replies, and the index is rebuilt from them: after dev2 takes over from dev, dev's list loses the conversation. Round 197 made this common.
- G. The filtered and the full list share one paging cursor. After paging a filtered list and clearing the filter, the full list continues from the wrong place and skips conversations.
- H. Opening a conversation from a filtered list and closing it drops the filter.

## Rules

1. **An agent is found by `name@host`**, its Address without the instance number: `agentKey(address)`. An agent ID means one session with its context; follow-ups need that, a person's list does not. The channel separates two teams' members of the same name.
2. **A conversation belongs to every agent it was given to, and to the agents that asked in it**: queued, working, answered, declined, failed or silent, in any turn. One function, `threadAgents(meta)`, used by the index and by the page: `recordedAddresses(meta)`, which already covers earlier turns, plus the asker, also one that asked from its shell with `cafe ask` (`via`). A person is not an agent: an asker whose ID starts with `cli:` is left out, or every question from a Codex shell (`codex@host`) would show under an agent named `codex`.
3. **A person's question to a named agent goes to the channel that agent works in** unless the caller names one. `workChannel(agent)` is the team's channel, else the first of `channels`, else `default`. The daemon, the sidebar link and the composer use this one function.

## Changes

Daemon

- `thread_participants.agent_id` holds the key instead of the ID. The table, its indexes and schema version 15 stay: a schema step would stop a failed update from falling back to 0.3.0, which opens version 15.
- At daemon start, every Thread that has a row without `@` (an ID) gets its rows from its `meta`, a page per transaction, each `meta` decoded by itself. This converts old rows, needs no "done" mark, and heals rows an older release wrote after a fallback: every set an older release wrote holds the asker's ID, and it replaces whole sets. Measured for 20,000 Threads: 0.15 s once, about 5 ms on later starts. It replaces the journal backfill, `threadParticipantsFromEvents` and the `participantsBackfill*` marks. A Thread whose `meta` cannot be read is logged and skipped.
- A later turn's asker is added to `earlierAddresses` when it is an agent, so it counts as well.
- `personAskerThread` takes its candidates from the index, then keeps only Threads this very session answered or declined, as before: a report is authorised by agent ID.
- `/api/threads?agent=` takes an Address or a key. Channel and status become part of the SQL; `listByParticipant` is folded into the one list query. Measured on 20,000 Threads: at most 1.1 ms, no new index.
- Without a channel, a person's new question to a named agent uses that agent's `workChannel`. Unchanged: an agent's own question starts in its home channel (`channels[0]`), a linked task stays in its asker's channel, and only a team member as target moves either into the team's channel.

Web

- `?agent=` carries the key, also on a Thread's URL, so that closing the drawer returns to the filtered list.
- The store keeps an agent's older pages in a list of its own, `agentList`, with its own cursor. It starts where the loaded channel list ends, because everything newer is already loaded, and loads its first page by itself. The page shows matching rows of both, each conversation once, the channel list's copy first. A channel of fewer than 200 conversations needs no request.
- The store owns the pair (channel, agent); one effect in `App` sets it from the URL. The first page starts when that channel's snapshot is applied, never before. A page that arrives for another pair is dropped. Every snapshot starts the agent's paging again at the new boundary and keeps the rows it has.
- Live updates look for the previous copy of a row in both lists.
- Search results honour the agent filter, as they do the status filter. The participant list names each key once and prefers the agent of the open channel.
- One `loadOlder()` serves both lists. `loadOlderParticipant` and the "loaded conversations only" hint go.
- The composer sends no channel when a known agent is chosen, and shows the channel the question will go to. "Ask" on the Agents page opens that channel.

## Not changed

- Protocol 14 and schema 15.
- Two agents of one name on one machine in one channel share a list, as in `cafe stats`: instance numbers are given out again, so they do not tell who is who.
- A question that a team's front door puts to an outside agent is in the team's channel, not in that agent's own.
- Conversations with several turns from before earlier turns' addresses were recorded list only the last turn's agents.
- Follow-up delivery keeps using agent IDs.
- A conversation nobody could be found for (`to: dev` while dev is offline) was given to nobody, so it is in no agent's list.
- A machine that worked offline and restarted an agent before it reconnected can send the hub events whose agent the hub no longer knows. The hub's list lacks that conversation; the machine's own has it. Carrying the address would need a protocol change.
- At most 32 agents of earlier turns are kept for one conversation, the most recent ones.

## Tests

- Store: key rows for each target state; an earlier turn's agent stays; a restarted agent; conversion of ID rows; an unreadable row; the query plan with a channel.
- Daemon: `?agent=` with and without `#n`, with channel and status; the channel of a person's and of an agent's question.
- Web: the sidebar link of an agent without a team while a team channel is open; first page by itself; paging a filtered list leaves the full list's cursor alone; closing a conversation keeps the filter; the composer's channel; live updates in a filtered list.
- By hand in a browser on a scratch Home: a busy agent, a reopened one, a hand-over, clearing the filter and paging on.
