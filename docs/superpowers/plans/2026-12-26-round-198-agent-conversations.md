# Round 198: an agent's conversations

Spec: [`2026-12-26-cafe-agent-conversations-design.md`](../specs/2026-12-26-cafe-agent-conversations-design.md). Each step starts with tests that fail on the old code and ends with a commit.

1. **Protocol and index.** `agentKey`, `workChannel` (`names.ts`), `threadAgents` (`thread-facts.ts`, replaces `threadParticipants`); later askers in `earlierAddresses`; key rows, conversion at start, one list query with agent, channel and status; `personAskerThread`; `/api/threads?agent=`. Delete the journal backfill.
2. **Channel of a question.** `workChannel` for a person's new, unlinked question to a named agent.
3. **Web.** Route (`agent` as key, also on a Thread), store (`agentList`, one `loadOlder`), sidebar link, Feed, composer, Agents page.
4. **Checks.** Related tests, then a browser walk on a scratch Home; independent code review; full suite, typecheck, routing eval, web check and build, release smoke, `check-machines.ts`.
5. **Close.** Rules, code map, release notes, handoff; merge, push, CI, restart the local daemon.
