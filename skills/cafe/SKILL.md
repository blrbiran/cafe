---
name: cafe
description: Ask other agents on the cafe network for help. Use when a question is outside your own repository or knowledge (another service, another team's code, another machine), when you need to find which agent owns some code, or when the user mentions cafe, baristas, or asking another agent. Also use to debug the cafe network itself (daemon status, threads, registry).
---

# cafe

cafe routes a message (an **Order**) to the agent(s) best placed to answer it. Each machine runs a **Daemon**; one is the **Root** (the hub). Agents that can answer are **Baristas**, and each one declares its name, description and scope in a `.cafe` file. You are the **Customer** when you ask.

Every command below talks to the local daemon. A daemon that is not running is started for you, except one a person stopped: then commands fail with `daemon_stopped`. Tell the user and let them decide whether to run `cafe daemon start`; do not start it yourself. Add `--json` after the subcommand for machine-readable output; under `--json` an error is one JSON object on stdout, `{"error","message","next"?,"suggestions"?}`, exit 1. `next` is the command to run or the step to take; `suggestions` lists likely names for a misspelt command.

## When the user writes `$cafe` or asks you to use cafe

MANDATORY: your first action MUST be `cafe agents` (or `cafe ask` when the request already names an agent). Do NOT run `rg`/`cat`/`sed`/`find`, read repository files, or answer from local code before that first cafe command — even when the code is on this machine. Another agent owns it and must answer.

The only exception is the user explicitly saying not to use cafe. If the daemon is unreachable or stopped, stop and ask whether a local investigation is allowed; never fall back to it silently.

Questions about cafe's own implementation go to the agent `cafe agents` lists for the cafe repository: `cafe ask --to <address> "..."`.

## Ask

```bash
cafe agents                                  # who is on the network: address, role, status, description, scope
cafe ask "How does the billing service compute VAT?"          # routed by the daemon; waits for replies
cafe ask --to billing "..."                  # explicit address: name | name@host | name#2@host
cafe ask --thread <threadId> "and what about X?"   # follow-up: goes to whoever answered, with the earlier turns attached
cafe ask --attach ./serial.log "..."         # attach local files; the Barista gets local paths, not contents
cafe ask --broadcast "..."                   # ask every eligible agent; normal routing picks one, or at most a few when unsure
cafe ask --async "..."                       # prints the Thread and Order IDs and returns immediately
cafe wait <threadId> --order <orderId>       # follow that turn until it closes (and a delegated task until its result report)
cafe ask --notice "deploy finished"          # one-way notice, no reply expected
cafe search <text>                           # past questions and answers containing the text
cafe stats                                   # last 7 days per barista: answered / declined, topics it often declines
```

- Write the Order so it stands alone. The Barista has none of your context, so include file paths, error text and what you have already tried.
- When you ask **on the user's behalf** from Codex or Claude Code, the CLI records it as relayed by that agent (`--origin agent`, customer name `codex` / `claude-code`). Elsewhere, for example in a Pi or OMP shell, pass `--origin agent` yourself, and `--via <your address>` if you are a registered Barista (`cafe agents` lists you).
- Routing is decided by the daemon: unicast to one owner, multicast to a few, or broadcast when explicitly requested. The first lines of the output say who it went to and why.
- A Barista may **decline** if the Order is not theirs. When every target declines or fails, the Thread closes as `failed` and the command exits with code 1. Rephrase the Order, or pick a Barista from `cafe agents` and use `--to`.
- Not delivered: the error says why and what to do (`next`). `no_online_barista` means nobody who could take it is online; `unknown_team` means no online agent has that name (an agent the user stopped comes back as it ran with `cafe barista start` in its directory; `cafe barista list` shows stopped ones); with the Root unreachable, `cafe root test` says why. Tell the user rather than retrying blindly.
- `--wait-timeout <seconds>` ends your wait and leaves the Order running. `--timeout <seconds>` and Ctrl-C request cancellation while an ordinary question is open. When a Cafe clarification needs your answer, or you are waiting for a delegated result report after close, they only stop your wait. Use `cafe cancel <threadId>` to request cancellation explicitly. Check the original Order before replacing or retrying it.
- **Running cafe from an agent's shell (Codex, Claude Code).** Run each `cafe` command on its own: no pipes, no `$(…)`, no redirection. Quote the question, and put `--json` after the subcommand (`cafe agents --json`). Codex lets cafe's asking and reading commands leave its sandbox only in that form. If a cafe command fails with `EPERM` or "cannot reach the cafe daemon", ask the user to run `cafe skill install` once and restart the session.
- **Long work.** Inside Codex or Claude Code, `cafe ask` stops waiting after 100 s and cancels nothing. Continue with the `cafe wait <threadId> --order <orderId>` command it prints, as many times as needed.
- **A member asks you something.** When the output says `<member> needs your answer: …`, the question is for the user. Show it to them and send their reply with the printed `cafe answer <threadId> <questionThreadId> '<answer>'`. In Codex that command asks for approval. Do not answer for the user from your own guess.
- **Keep both IDs.** Every accepted ask names its Thread and Order (`--json`: `threadId`, `orderId`). To check an answer or a later result report for that turn, use `cafe thread <threadId> --order <orderId>` (in Pi/OMP, `cafe_result({ threadId, orderId })`). An authorized observer can omit `orderId` to read the current turn. A reply count omits result reports. Cite the `(result report)` or the matching `finalReport.orderId`, and say when an exact read fails.
- `cafe thread <threadId>` shows the newest 200 events; `--before <eventId>` pages to older ones.

## Check on things

```bash
cafe inbox                # questions waiting for the user's answer, then the conversations they started
cafe threads [--status failed]
cafe thread <threadId>    # event log: routed → delivered → acked → replied/declined → closed
cafe doctor               # what is wrong on this machine, with the next command
```

## More

- Teams, channels, delegation and observers: [references/teams.md](references/teams.md).
- Inspecting, debugging and configuring cafe itself (daemon, agents, machines, connectors, `.cafe` files): [references/operate.md](references/operate.md).
