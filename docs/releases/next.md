# Next release (notes so far)

The version is decided when the maintainer releases. See `docs/handoff/handoff.md`.

## Changes

- **Network protocol 16.** Upgrade connected machines together. There is no storage schema change in this round.

- **Open sessions survive an update.** When this machine's Cafe moves to a new protocol, open pi and Claude Code sessions, `cafe serve` and `cafe barista run` load the new version by themselves once they are idle. The conversation stays, and answers a pi session still waits for arrive as usual. oh-my-pi cannot reload an extension; its status line asks you to restart it. **Sessions opened with 0.3.0 or older need one last restart.**
- **A read-only pi or oh-my-pi member can call only the read-only tools.** Cafe now refuses every other call inside the member. Before, a read-only oh-my-pi member could call the tools of MCP servers in your own configuration, also ones that change things.
- **A read-only Codex or Claude Code agent no longer loads the MCP servers of your own configuration.** They run outside the agent's sandbox. Give an agent `--write` (or `access: write`) if it needs them.
- **Read-only pi and oh-my-pi members start as fast as any other.** Cafe no longer runs a trial copy first, which on a busy machine could keep a member offline for minutes.
- `cafe barista list --json`: `probeCode`, `probeRetries` and `probeRetryLimit` are gone; `failureCode` says `not_found` or `unsupported_runtime`.
- **Cancelling a question to a Codex agent also stops the command it was running.** Before, `cafe barista start --agent codex` left it running. A Codex that stops answering is restarted instead of holding its question forever.
- **A reconnect no longer repeats an answer.** After a daemon restart or a dropped link, a pi or oh-my-pi session was given the final answers of its last day's closed questions again as "a later answer", and started a model turn for each.
- A background pi or oh-my-pi that runs without joining the network points to its log.
- **Cafe knows which agent asked.** When pi, oh-my-pi or Claude Code runs `cafe ask` in its shell, the Order names that agent, and routing by itself, to its team or to its duty no longer gives the question back to it. That shell can also report on and delegate from the Orders of its own machine's person.
- **Stop or start a team by name.** `cafe team stop shop` and `cafe team start shop` work from any directory, and the Teams page has both buttons. `cafe team stop` in a directory whose team was never started now says so instead of reporting success.
- **A new request does not interrupt a goal.** A pi or oh-my-pi front door puts an unrelated request in its queue, unless you say it is urgent. The request shows as queued, starts by itself when the work under way is finished, and is answered in the same conversation. See the team goals guide.
- **Edit a request that still waits.** Use **Edit the queued request** on its Web page, or `cafe ask --thread <id> --replace "<new text>"`. Its files, deadline and place as the conversation's title stay, and the agent sees only the new text. Before, a replacement lost the files without saying so and still gave the agent the old text. `cafe wait` on the old request names the new one.
- **"Queued" is now exact for every agent.** Cafe records when an agent begins on a request. Until then the request shows as queued and can be edited, also with Codex, Claude Code and `cafe serve`. The time shown as "working" starts when the work does.
- **Waiting no longer uses up the time for the work.** A request may wait a day for its agent and then has six hours. Before, one that had waited long could fail right after it began.
- A request that was cancelled, replaced or answered by someone else while it waited is not started any more. This also holds for a question to several agents.
- `cafe stats` shows waiting, first reply and work separately. "First reply" was wrong for conversations with follow-ups.
- An edited request counts as one turn in the lists.
- When the disk or the database refuses a write, an answer that was not saved is no longer shown as given.
- A connector's log stays under 16 MB, with one older part beside it, like the logs of members.
- **A malformed message can no longer exhaust the daemon's memory** (zod advisory GHSA-mrhx-c7xc-m3w5). It took the network token or a program on the same machine. A request from an agent or a page is now at most 8 MB; a larger one gets a clear error.
- Input errors read more plainly, such as "Must be at least 1". In `--json` output, `issues[].code` has new names, for example `invalid_value` instead of `invalid_enum_value`.
- On a conversation's Web page you can write the next question while the last one is being answered.
- A follow-up after a cancelled question tells the agent that the question was cancelled.
- **A restart no longer interrupts a team's goal.** When Cafe restarts (an update, a changed setting, a crash), background pi and oh-my-pi members keep their conversation, the requests they had not started, and the work they handed out. Only the step in progress fails; the front door hands out what is missing.
- **Stopping a member hands its waiting requests back at once** and says for each whether anything may have been changed. Its next start is a new conversation.
- Ctrl-C while `cafe ask` waits for a request that no agent has started stops waiting; the request stays, with any agent. Before, it was cancelled. `cafe cancel` cancels it.
- The CLI and the Web no longer say "finished it alone" about a request that failed.
- **Cafe shows what stopped agents left running**, such as a preview server that still holds a port: when a command stops, syncs, moves or removes a team or stops an agent, and at any time in `cafe doctor`. The Teams page shows them for its team. It does not end these programs, because someone may be using one, and it cannot see every program.
- **Every setting that waits for a restart is shown** by `cafe config diff` and on the Settings page.
- **A lost or damaged operator key no longer keeps the daemon down.** Restore the file, or run `cafe operator rotate --reset --yes`. A key file whose permissions let other users in is tightened and still counts.
- **A piece of work keeps one conversation.** A retry, a fix after review or a hand-over continues the linked conversation of that piece, also when a later request asks for it. It shows who has the piece and what happened before, and the next member gets that history. Before, each attempt was a new linked task without it. From a shell: `cafe ask --delegate --thread <linked thread> --parent-thread <thread>`.
- **Two requests can go on side by side.** A pi or oh-my-pi front door gives an independent request to a developer who is free and has a directory of its own, instead of queueing it, and has the merged result tested.
- **After more work, a request needs a new report.** A task no longer reads as done because of a report from before the last round.
- **You can change a member between terminal and background, move it or remove it.** Cafe only asks you to close its terminal if that is still open, and names the process.
- **Lists and conversations name who has each request**, such as "dev2 is working" or "Queued · dev starts it by itself". `cafe threads --status queued` lists the waiting ones, and `cafe thread` says it too.
- **The conversation page is much shorter.** The status is in one place, Answers holds only answers, linked tasks are folded until one needs you, and a long request shows its first lines with **Show all**.
- **Choosing an agent on the Web shows all its conversations in the channel it works in**: also those from before its last restart, those it has not answered yet, and those someone else took over. Older ones load by themselves, and the list is still there after you close a conversation. Choosing a team opens its channel.
- **A question to an agent goes to the channel that agent works in** unless you name one with `--channel`. "Ask it" on the Agents page put a team member's question in `#default`, and `cafe ask --to` did so for an agent without a team but with a channel of its own. A question an agent asks with `cafe ask` in its shell goes to that agent's own channel, as one asked with its tool does.
- `GET /api/threads?agent=` takes the agent's name, such as `dev@mac`, not its ID. Links with an ID open the unfiltered list.
- **An early acknowledgement no longer looks like delivery.** While delegated pieces run, or while their result is still due, `cafe threads` and `cafe wait` say so even if the parent Order has closed or received an earlier report. The CLI's JSON includes `shownStatus` in `cafe threads` and `cafe thread` alongside the raw execution status.
- **A delegated wake writes back to the right request.** Pi and oh-my-pi bind a result to the wake they are handling, even when a different child finishes during that turn. When a provider confirms that reasoning exhausted the output budget, Cafe suggests adjusting those limits without posting the raw provider error.
- **Team start previews show what will happen.** The daemon checks the same roster and launch guardrails as a real start without starting the daemon, publishing the roster or launching a member. Text describes already-present, background and terminal members; permission hints apply to the selected members.
- **Team and conversation progress is easier to scan on the Web.** Responses identify the member, not only their role. Linked tasks have status badges and a short count. The sidebar distinguishes explicitly stopped background members from a team merely being offline.

- **A background Pi stops an expired request and then takes the next one.** A fixed deadline interrupts that specific run. The next request waits for run cleanup. An expired request that never ran is skipped even if the member missed its close notice.
- **A local delegated result can arrive without a follow-up.** When the front door sees the confirmed outcomes of all its directly assigned pieces on this machine, its normal final answer goes to the original conversation. If it sends more work, it must wait for the new results. Explicit reports still work.
- **Open a conversation at its latest message.** Read earlier turns in order, or use **Jump to latest** without reopening the conversation.
- **Teams you have stopped no longer fill the Agents rail.** They remain in Teams, where they can be started again. An offline or failed team still shows in the rail.
- **A brief pause of the machine no longer immediately ends work that can reconnect and answer.** Cafe waits briefly for the original assignment if the local daemon was paused across its heartbeat lease. Fixed deadlines still apply. Losing an accepted assignment's heartbeat or connection does not send a second copy of the same work to another candidate.
- **`cafe threads --status` and the HTTP Threads filter match the displayed state.** Use `queued`, `working`, or `awaiting_report` to get that exact group of conversations. The JSON `status` field still shows the underlying Order state; the CLI's `shownStatus` says what was selected.

## Removed

- `cafe team release-tui`, `cafe team paths --stale` and `/api/team-tui-reservations`: there is nothing to release by hand any more.
- The totals of failed and finished conversations in `cafe team status`.

- `cafe serve --preset` and `--write`. Use `cafe barista start --agent codex` or `--agent claude`; `cafe serve --exec "<command>"` stays for your own command.
- `cafe ask --escalate`. To ask who sent you an Order, put the question in your reply, or use `cafe_ask` with `escalate: true` in pi and oh-my-pi.
- `DELETE /api/baristas?team=…`. Use `POST /api/team-stop`.
