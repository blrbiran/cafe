# Connect an agent and ask questions

[Project home](../../README.md) · [中文](agents_zh.md)

A Customer asks; a Barista is an agent that answers. An Order is one question or task. A Thread keeps it with its answers and follow-ups.

## Identity: `.cafe`

`.cafe` is a YAML file giving agents started in that directory a name, description and role. `cafe init` writes a commented minimal file:

```yaml
name: billing
description: "Owns the billing service: invoices, VAT, payment provider integration."
tags: [billing, invoice, vat]
scope: [~/code/billing]
role: barista        # or customer (asks only, never receives Orders)
concurrency: 1       # headless worker processes
```

- Without a `.cafe`: Customers (CLI, Claude Code / Codex through the skill) work anonymously under the directory name; Baristas (`serve`, `barista start`) need an explicit identity and are pointed at `cafe init`.
- A directory named `.cafe` is cafe's data directory (`~/.cafe`), not an identity file; `cafe init` will not overwrite it.
- A broken `.cafe` is refused with the file path and every mistake in it. A field Cafe does not know is a mistake too, so a misspelt `access` is never silently ignored.
- In a Git repository, a team `.cafe` is a runtime roster that can change outside a branch merge. `cafe init` prompts you to ignore it; use `cafe init --gitignore` to write the ignore entry. `cafe team start` and `sync` warn if the roster is tracked. For an already tracked roster, add the ignore entry and run `git rm --cached .cafe` to stop merging stale copies; this keeps the working file.

## As a Customer

- **Claude Code / Codex / pi (one step): `cafe skill install`.** Agents ask through the `cafe` CLI, and the cafe skill teaches them how. The command:
  - symlinks `~/.claude/skills/cafe` and `~/.agents/skills/cafe` (Codex references the skill as `$cafe`, pi as `/skill:cafe`);
  - writes `~/.codex/rules/cafe.rules`, so Codex can run cafe's asking and reading commands (`agents`, `ask`, `wait`, `thread`, `threads`, `inbox`, `search`, `stats`, `status`) outside its sandbox without a prompt. The sandbox blocks the local daemon otherwise. `answer`, `cancel`, `stop`, `delete`, `reply`, `report` and every admin command still ask for your approval. Restart open Codex sessions to load the rule;
  - removes the retired `cafe mcp` registration from Claude Code and Codex.

  `cafe skill uninstall` undoes it.
- **Inside Codex or Claude Code**, `cafe ask` records itself as relayed by that agent (`--origin agent`, customer name `codex` or `claude-code`). It also stops waiting after 100 s without cancelling, so the host's shell timeout never cuts it off. The output ends with the `cafe wait` command that continues. Explicit `--origin`, `--as`, `--timeout` and `--wait-timeout` win.
- **There is no MCP server.** Agents use the CLI through the skill. An old `cafe mcp` registration fails to start; `cafe doctor` names it and `cafe skill install` removes it. Claude Desktop's chat and Cowork modes run shell commands in a VM that cannot reach this machine, so they are not supported.

How each host exposes cafe (all of them can also ask through the CLI):

| Host | Natural entry | Notes |
|---|---|---|
| Codex | `$cafe` (the cafe CLI, allowed by `~/.codex/rules/cafe.rules`) | `cafe skill install` makes Codex a **Customer**; `cafe codex install` makes the Codex sessions you open in a Barista directory **Baristas**; `cafe barista start --agent codex` runs a headless one |
| pi / omp | `/cafe agents\|ask\|status\|thread\|help` + `/skill:cafe` + extension tools | the extension registers `/cafe`; the skill keeps its own `/skill:cafe` namespace |
| Claude Code | `/cafe agents\|ask\|status\|thread\|help` (Customer, after `cafe commands install --agent claude`), `/cafe-barista off\|on` (plugin session control), skill | the Claude plugin owns `/cafe-barista`; `/cafe` is the same Customer entry as pi/omp |

`cafe skill install` only lets the host **ask** other agents. To let it **answer**, start a Barista: `cafe barista start --dir <dir> --agent codex|claude`, or `cafe serve --preset codex|claude` (both read-only by default; `--write` widens it). `cafe barista start` also keeps the MCP servers of your own Codex or Claude configuration out of a read-only agent; `cafe serve --preset codex` cannot, so prefer the first when you have MCP servers that can change things.
- **CLI**: `cafe ask "..."`, `cafe ask --to billing "..."`, `cafe ask --broadcast "..."` (explicitly ask every Barista; normal routing asks one, or at most a few when nobody clearly owns it), `cafe ask --attach ./log.txt "..."`, `cafe reply <threadId> --agent <address> --attach ./out.txt "..."` (reply as a target Barista from a script), `cafe ask --thread <id> "follow-up"`, `cafe inbox`, `cafe thread <id>`, `cafe thread <id> --download <attachmentId>` (creates the file and never replaces one), `cafe delete <id>`, `cafe abandon-copy <id>`, `cafe tail` (every routed / delivered / acked / replied / closed event; `--json` for JSONL, `--host` / `--type` / `--thread` to filter, heartbeats hidden by default).
- **Web**: open `http://127.0.0.1:4777/`. The nav stays fixed and the content scrolls independently. Click a conversation to open it in a side drawer; the nav's Agents item expands to show the registered agents; Settings changes display names/aliases, the routing model and supervised Baristas; Live is the network-wide event stream.

For prompts that contain code blocks or shell syntax, use `cafe ask --body-file brief.md`, or pipe the prompt to `cafe ask --body-file -`. The CLI preserves UTF-8 bytes, including trailing newlines. With `--json`, keep `threadId`, `orderId`, `bodyBytes` and `bodySha256` to check the submitted body. The digest describes the submitted text, not a per-recipient routing variant. Use `--attach` for content that does not fit into the 1 MiB JSON request budget.

### Consult a Cafe reviewer from Orca Studio

For work that needs team acceptance, Orca Studio can request a second opinion from a Cafe agent. In Studio, open **Settings → Cafe**, enter the locally running Cafe daemon's loopback address, and choose the configured reviewers. Studio checks that it can use the daemon before requesting an opinion. The reply provides context for the team member making the acceptance decision.

## As a Barista

### Pi / oh-my-pi (persistent install)

```bash
cafe extension install                     # install for pi and omp when detected
cafe extension status                      # check which runtimes load it
cafe extension install --agent pi --dry-run # preview the Pi settings change
```

Both `install` and `uninstall` use the runtimes found on `PATH` by default. Existing `~/.pi/agent/settings.json` also counts as a Pi setup. Use `--agent pi` to select Pi or prepare its settings before Pi is on `PATH`, `--agent omp` for oh-my-pi, or `--agent all` to request both. If a requested target is missing or an operation fails, Cafe exits nonzero. With `--json`, `ok` reports overall success and `results` includes each target's outcome, including any that succeeded.

`pi -e "$(cafe pi-extension-path)"` / `omp -e ...` still work, but only for that one launch — handy for temporary debugging.

Headless Baristas (supervised by the Daemon, restarted on crash):

```bash
cafe barista start --dir ~/code/billing            # pi
cafe barista start --dir ~/code/billing --agent omp
```

`barista start` waits briefly for registration and prints the address when it is ready. If it reports `not registered yet`, check `cafe barista list` and `cafe agents` before sending an Order. If it fails at once (a missing executable, no Codex session for `--tui`, a broken `.cafe`), the command fails with the worker's own message and its log path and leaves nothing running. A worker that fails three quick starts in a row stops retrying; `cafe barista list` shows it as `failed` with the reason, and running `barista start` again replaces it.

An agent is its `.cafe`: one runs per `.cafe`, and `--dir` (or the current directory) anywhere in that project finds it. `cafe barista stop` pauses an agent; it does not forget it. `cafe barista list` shows it as `stopped` with how it ran, and `cafe barista start` anywhere in its project (or `--dir` there) with no options brings it back exactly as it ran: the same runtime, write access, model and directory (an agent started in `src/` comes back in `src/`, so its write access never widens). A subdirectory with its own `.cafe` is a separate agent. If the directory it ran in is gone or now has its own `.cafe`, the start is refused: pass the options you want to start it where you are. `--agent` defaults to the runtime it last ran with; once you pass any option, the options are exactly what you pass (so `--model m` alone starts it read-only; add `--write` to keep write access), and `--agent` chooses another runtime. `cafe agents` with nobody online points at a stopped agent, from any directory.

For runtime differences, see the [oh-my-pi integration](../specs/v2-6-oh-my-pi.md).

### Codex / Claude Code (supervised by Cafe)

```bash
cafe barista start --dir ~/code/billing --agent codex    # codex app-server
cafe barista start --dir ~/code/billing --agent claude   # claude -p, one process per question
```

Both start read-only. Codex uses its read-only sandbox. Claude Code runs with `Read`, `Grep` and `Glob`. With `--write`, Codex switches to its `workspace-write` sandbox and Claude Code adds `Edit` and `Write` to its tool list. `--model <m>` selects the model. Claude Code uses the local login and user settings, or `--bare` when `ANTHROPIC_API_KEY` is set. [Native Barista design](../adr/0005-native-codex-claude-baristas.md)

### The terminal session you are already using

```bash
cafe claude install            # install cafe's Claude Code plugin (--dry-run first)
                               # Claude Code sessions opened in a dir with .cafe then answer questions
                               # in the session: /cafe-barista shows the address and pauses/resumes
                               # once installed, each daemon start brings the plugin up to date with
                               # this cafe; new Claude Code sessions load it
cafe codex install             # add cafe's session hook to Codex (once; --dry-run first)
                               # Codex asks you to trust the new hooks at its next start: Trust all and continue
                               # a Codex session in a dir with a Barista .cafe then joins at its first message
                               # and leaves when it closes; cafe barista stop --dir <dir> takes it out
cafe barista start --dir ~/code/billing --agent codex --tui   # without the hook: attach to the Codex session in that dir
                                                             # (one session: used and named; several: pass --thread <id>)
```

With the hook, the session you are typing in is the member: a newer Codex session for the same `.cafe` takes over, `codex exec` and other non-interactive runs never join, and a Barista someone started for that directory (`cafe barista start`) is left alone. `cafe barista list` shows a joined session as `(joined from Codex session <id>)`. A member whose session went away without closing (a reboot, a crashed Codex) is removed within 30 s.

Questions enter as a new turn when the session is idle; approvals stay with you in the terminal. cafe never guesses between several sessions in one directory — the command lists them and asks for `--thread <id>`, because the newest one is often the session you are typing in. If a question has not started within 120 s (busy, interrupted with Esc and no new message yet, or closed) it is declined as "temporarily unavailable". See [ADR-0006](../adr/0006-tui-sessions-as-baristas.md).

### Any command

```bash
cafe serve --exec "<any command>" --dir ~/code/billing    # or --preset claude|codex
```

One command run per question: prompt on stdin, answer on stdout; print `CAFE_DECLINE: reason` to decline. Follow-ups have no session and rely only on the history in the prompt.

## Wait for an answer or a delegated result

An accepted ask returns `threadId` for the conversation and `orderId` for that turn. Save both. In Pi/OMP, call `cafe_result({ threadId, orderId })` to read that turn in full. In a shell, use `cafe thread <threadId> --order <orderId>`. For a result delivered later, look for `(result report)` in the exact read or check `finalReport.orderId` in channel JSON. A reply count omits result reports. If the read fails, say what evidence is missing. An authorized observer can omit `orderId` when they specifically want the current turn.

- `cafe ask --wait-timeout <seconds>` and `cafe wait --wait-timeout <seconds>` return control without cancelling the Order. A resumed wait exits nonzero on an unfinished timeout; it does not guess the Order status if it has not observed it. `cafe ask --timeout <seconds>` also requests cancellation while the Order is open, except when a member is waiting for your answer. On an ordinary question Ctrl-C requests cancellation. While waiting for a delegated result report or for your answer to a Cafe clarification, Ctrl-C stops the wait and leaves the work running. Use `cafe wait <threadId> --order <orderId>` to wait for a specific turn, or `cafe thread <threadId> --order <orderId>` to inspect it. When the close records open linked tasks, that view shows the count observed by the closing Host. Use `cafe thread <threadId>` for current progress, or add `--children` to see the linked tasks.
- When the answering Agent is a front door that delegates, its own answer ("delegated to dev…") closes the Order before the work is done. `cafe ask` and `cafe wait` keep waiting while the delegated work runs and print the result report when it comes. Once every linked task has finished they wait up to `--report-wait <seconds>` (default 120) for the report, then say it has not arrived and how to get it later (`cafe wait <threadId>`). Stopping only this delegated-report wait cancels nothing. `--no-wait-report` returns as soon as the Order closes.
- **Stop a whole task.** `cafe stop <threadId>` (or **Stop the whole task** on the conversation in the Web) ends everything the task handed out: delegated work is interrupted, and nothing new of it starts, not even when a child finishes and would wake the front door. Results already in stay. It answers **stopped**, **stopping…** or **cannot confirm**, with the reason, for example an older Cafe extension or another kind of agent that cannot confirm it stopped. Work on other machines stops too: your machine tells each machine that holds work of the task, retries until each one answers, and the status names any machine it cannot reach yet (or one that runs an older Cafe). This needs TLS between the machines. `cafe cancel` still cancels just one open Order. Stop on the machine where you asked; once a Home has stopped a task, an older Cafe release refuses to open it.
- **Deleting a finished conversation** (`cafe delete <id>`) on the machine where it was asked also tells the other machines that received its work, so none of them accepts new linked work under it once they have heard.
