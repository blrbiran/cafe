# cafe: teams and channels

Read this when you run, join or address a team, a channel or an observer. Asking one agent needs only SKILL.md.

## Teams and channels

A `.cafe` may declare one team with **exactly one orchestrator**; each member is
one process with a duty, directory and channel. `cafe team start` fills in
missing headless members and never touches a session you started yourself.

```bash
cafe team start [member…] --dir <roster dir> --dry-run   # plan; --force starts an unowned same-name member
cafe team sync --dry-run                                 # preview starts, restarts and stops without applying
cafe team sync                                           # apply .cafe; keep members stopped by a person stopped
cafe team status                                         # roster, online, current Thread, revision, warnings
cafe team context <member>                               # the playbook that member receives
cafe team stop [team | member…]                          # only supervised members; TUI sessions stay; they stay stopped until `team start`
                                                         # start, stop and sync take a synced team's name from any directory
cafe team remove <team>                                  # stop managed workers and remove the roster; close open TUIs first
cafe ask --channel <name> "..."                          # post to a channel instead of your home channel
cafe ask --collect all "..."                             # multicast: wait for every target or the deadline
cafe channel list                                        # channels, Thread counts, teams (and channel conflicts)
cafe channel threads <name> [--after <ms>]               # one channel's Threads (observer catch-up)
```

- `.cafe` accepts only known fields; an unknown or misspelt one is an error that
  names it. While the file is wrong, `sync` and `start` refuse and the running
  team keeps the roster of its last sync; `cafe team stop` still works.
- `to: <team>` reaches **only the orchestrator** (the team's front door). A
  fresh message in the team channel with no `to:` does the same. `to: <member>`
  assigns one member; `to: <duty>` asks the unique online member with that duty.
  Reaching everyone requires an explicit `broadcast: true`.
- A follow-up goes to the previous turn's final responders, then that turn's
  targets; if none are online it fails as `responders_offline` instead of
  falling back to rules/LLM routing.
- A registering member receives a team playbook (its duty, the roster, how to
  assign/report/escalate). A roster change pushes one short `team/roster` note
  to online members; it is not an Order and does not trigger a turn.
- To ask the sender of the Order you are handling: with the `cafe_ask` tool (pi/omp)
  use `escalate: true`; without it, say what you need in your answer, and their
  follow-up in the same Thread brings it.
- A sub-Thread (`escalate`) is linked by `parentThreadId`; it never falls back
  to routing or an implicit broadcast. Use `to:` to delegate, `broadcast: true`
  to address the whole channel. A piece of work keeps one child Thread: continue
  it with `threadId`. The Web shows the links and who has each task.
- `collect: all` reports deadline silences as skipped (auditable), not declines;
  `ThreadMeta.targetStates` names who is still silent. `collect` belongs to the
  asker (`cafe ask --collect all`), never to a roster member; a `.cafe` member
  that sets it is rejected so the setting cannot silently do nothing.
- An `observer: true` member is excluded from normal routing, but an Order
  addressed to it explicitly (a member name, or `to:` in its channel) is still
  delivered: acknowledge and answer that Order. It receives one channel digest
  per interval (not one message per Order), can send fresh Orders, and should
  not act on Orders it only saw in a digest. Routine findings go in its record
  or its next requested review. Combine urgent findings into one Order when the
  orchestrator must act now. Report verified work when ready. For supplemental
  review, ask the observer separately with the original Thread and Order IDs,
  then cite the exact review and say if it is pending. Keep required reviews and
  approvals as dependencies. Attribute returned evidence and preserve its coverage
  limits. Run the observer on the Root or the team's Host. The Root
  publishes the complete digest while online. A child publishes `partial` while
  the Root is offline.
- Channels are **not permissions**. The Web shows channel chips and a Teams page;
  the composer always names its destination (`→ #channel`), defaulting to the
  team's orchestrator in a team channel.
- **One release per network:** every machine runs the same cafe release. A
  daemon refuses a connection on another protocol, and the CLI refuses to talk
  to a daemon on another protocol before sending anything (`protocol_mismatch`).
  After upgrading, restart the daemon (`cafe daemon restart`) and every agent
  session; `cafe doctor` shows the protocol check.
