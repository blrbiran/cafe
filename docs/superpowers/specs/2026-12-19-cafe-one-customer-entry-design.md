# One Customer entry: the CLI, taught by the skill (remove `cafe mcp`)

Status: rev.2 (2026-12-19, Round 160; rev.2 folds in the independent review, record at the end). Owner decision: remove MCP entirely; Claude Desktop chat/Cowork is not a target.

## 1. Problem

Cafe has two Customer implementations for coding agents:

- the CLI (`cafe ask/wait/answer/cancel/thread/inbox/search`), taught to agents by the `cafe` skill;
- `cafe mcp` (`packages/cli/src/mcp.ts`, 523 lines + 544 lines of tests), a second stdio implementation of ask/wait/cancel/reply/report with its own identity (`<home>/mcp-owner.key`).

The two drift. Found this round: a member's clarification in an MCP-started conversation is invisible to the MCP caller. `waitOrder` reads only the parent Thread's events for that Order (`mcp.ts:215`), so the clarification, which is a child Thread, never appears. The agent waits out its budget with "Not answered yet" while the question sits in the person's Web "Mine" page. The CLI has handled the same case since #294 (`follow.ts:111-170`). Other drift: MCP decides report waits with `pendingChildren: 0` (`mcp.ts:262`), and it has no inbox, thread or search. Every waiting rule must be written twice, or MCP falls behind. The MCP tool definitions and server instructions also sit in every agent session's context, and the docs have to explain "MCP or skill?".

MCP existed for one reason that still holds: **Codex's sandbox blocks the CLI from reaching the daemon**. Verified on codex-cli 0.176.1: `codex sandbox -- cafe agents --json` fails with `EPERM`, and so does a Unix socket connect. MCP servers run outside the sandbox.

## 2. Verified facts behind the decision

1. **Codex rules lift the sandbox for one command prefix without prompts.** A temporary `CODEX_HOME` with only `prefix_rule(pattern=["cafe"], decision="allow")`, running `codex exec -s workspace-write`:
   - `cafe agents --json` ran outside the sandbox and listed 9 agents, with no prompt;
   - `cafe search "where do tests live?" --json` also succeeded (399 ms).

   The documented semantics of `allow` are "run outside the sandbox without prompting". The same `~/.codex` is used by the Codex CLI, the ChatGPT desktop app's Codex and the IDE extension.
2. **Limit of that rule.** A pipeline (`cafe … | head`) is split, and the unmatched `head` makes the whole command need approval. A script with expansions (`$VAR`, `$(…)`, redirection) is not split, so it does not match and falls back to an approval prompt. It degrades; it does not break.
3. **Long waits are fine.** A Codex exec of `sleep 150; echo finished-ok` waited 149.9 s in one shell call and returned the output.
4. **Claude Code** runs Bash unsandboxed by default; the CLI path already works there (this repo's own sessions use the `cafe` skill).
5. **Claude Desktop chat/Cowork** run shell commands in a VM that cannot reach the host. Only a local MCP server could serve them. The owner does not use these modes, so they are not a target. If they ever are, a thin MCP transport that execs the CLI can be added then; the CLI being the only implementation keeps that cheap.

## 3. Design

**One implementation (the CLI), one manual (the skill), and per host only a grant to run `cafe`.**

### 3.1 Remove the MCP Customer

Delete:
- `packages/cli/src/mcp.ts`;
- `mcpOwnerKey()` (`context.ts`);
- the MCP tests (`tests/mcp.test.ts`, `mcp-report-wait.test.ts`, `mcp-install-rerun.test.ts`);
- the MCP case in `tests/lan-https.test.ts` (the CLI's HTTPS path is covered elsewhere; check this when deleting);
- MCP mentions in the help text, `init` hints, README, guides, GLOSSARY and CONTRIBUTING.

Not touched:
- the daemon. It never knew MCP: the owner key is opaque.
- the stored owner digests of Orders started with the old MCP key. §4.6 `controls()` already lets the person cancel, stop and answer them, so they need no migration.
- `<home>/mcp-owner.key` on disk. It is left alone: nothing reads it, and deleting user files is not needed.

**Identity.** Every Customer on this Home is now the person (the CLI key). This removes the Round 159 rule "MCP never shares the CLI key"; there is no MCP left.

### 3.2 The CLI knows its caller (replaces what MCP set implicitly)

MCP marked every ask `origin: "agent"`, labelled it with the client's name, and capped each wait at 100 s for host tool timeouts. The CLI gets the same facts from **one function**, `callerDefaults(env)` in `packages/cli/src/context.ts`:

| environment | origin | as | default wait |
|---|---|---|---|
| `CODEX_THREAD_ID` set (Codex CLI, desktop, IDE; verified on 0.176.1) | `agent` | `codex` | 100 s |
| `CLAUDECODE=1` (Claude Code Bash) | `agent` | `claude-code` | 100 s |
| otherwise | `human` | `cli` | none (follow until done) |

- Explicit `--origin`, `--as`, `--timeout` and `--wait-timeout` always win.
- The default wait means `ask` and `wait` stop waiting after 100 s. Nothing is cancelled. The output ends with the exact `cafe wait <thread> --order <order>` command.
- The 100 s limit keeps a host from killing the shell first; the Claude Code Bash default is 120 s. The thread ID is already printed before the wait starts.
- An agent host also **hands a member's question back at once** (`handBackOnQuestion`). It has no terminal to answer at, so waiting out the 100 s only delays the person. `ask`/`wait` stop as soon as a question for the person is open. They print each question once, with its `cafe answer` command and the `cafe wait` that continues, and cancel nothing (#294 rules). This is the problem MCP had (§1), fixed at the right place.
- `ensureDaemon()` removes the two marker variables, `CODEX_THREAD_ID` and `CLAUDECODE`, from the environment of a daemon it spawns. Otherwise a daemon started by an agent's first `cafe ask` would pass them on, and its workers' own `cafe` calls would be labelled as that host. Other variables are user configuration and are kept, for example `CODEX_HOME` and provider settings such as `CLAUDE_CODE_USE_BEDROCK`.

### 3.3 Make the Customer commands safe to allow by prefix

A Codex rule matches an argv prefix, so it allows every flag of an allowed subcommand. Customer subcommands must therefore not carry admin or destructive flags.

- `cafe thread --rm <id>` moves to **`cafe delete <threadId>`**.
- `cafe thread <id> --abandon-copy` and `cafe threads --owned-by <host> --abandon-copies [--yes]` become one command: **`cafe abandon-copy <threadId>` | `cafe abandon-copy --owned-by <host> [--yes]`**.
- The old flags stay for one release as hidden options that fail with "moved: use `cafe …`".
- Every place that prints those commands is updated: daemon health `next:`, `cafe host` output, Web i18n, SKILL.md and the guides.
- `cafe thread --download` refuses to overwrite an existing file and names the conflicting path. The `wx` open flag makes this atomic. A download can create a new file under `--out`, but it can never replace one.

After this, `thread` and `threads` only read.

### 3.4 `cafe skill install` grants the run

`cafe skill install` keeps linking `skills/cafe` into `~/.claude/skills/cafe` and `~/.agents/skills/cafe`. In addition:

1. **Codex rule.** When a Codex home exists (`$CODEX_HOME`, else `~/.codex`, is a directory), it writes `<codexHome>/rules/cafe.rules`. The file is owned by cafe and starts with `# managed by cafe skill install`. The rule:
   ```
   prefix_rule(
       pattern = ["cafe", ["agents", "ask", "wait", "thread", "threads", "inbox", "search", "stats", "status"]],
       decision = "allow",
       justification = "cafe Customer commands talk to the local cafe daemon on 127.0.0.1",
       match = ["cafe agents --json", "cafe ask \"where do the tests live?\"", "cafe thread T1 --order O1"],
       not_match = ["cafe answer T1 C1 yes", "cafe cancel T1", "cafe delete T1", "cafe daemon stop", "cafe config set token x", "cafe reply T1 --agent a x"],
   )
   ```
   - **Not allowed without a prompt:**
     - `answer`: a clarification is addressed to the person. Under §4.6 the CLI key can answer any question on this Home, so the person approves each answer that their agent sends.
     - `cancel` and `stop`: the CLI key controls all local work.
     - `delete` and `abandon-copy`.
     - `reply` and `report` (operator and result paths).
     - every admin group.
   - **Allowed on purpose, and documented as such:**
     - `ask --attach` and `--body-file` read a local file and send it to the person's own Cafe network. The agent could already read the file inside the sandbox and paste it into the question, so this grants no new reach beyond the person's machines.
     - `thread --download` creates new files under `--out` (§3.3).
     - `status`, `agents` and `ask` may start the local daemon (`ensureDaemon`), as they do in a terminal.
   - The global `--json` must come after the subcommand (`cafe agents --json`): `cafe --json agents` does not match the rule. The skill writes it that way.
   - A file that exists without the header is not ours: skip it and report it, or replace it with `--force`.
   - Identical bytes are not rewritten. Writes are atomic (temp file plus rename).
   - The output says that open Codex sessions must restart to load the rule.
2. **Legacy MCP registration.**
   - **Claude Code:** read `~/.claude.json` → `mcpServers.cafe`. This is user scope, which is where `cafe mcp install` put it.
   - **Codex:** run `codex mcp get cafe --json` (86 ms; it does not start the server, and it avoids parsing TOML by hand).
   - An entry is ours when its command plus args match `/cafe(\.js)?\b.*\bmcp\b/`. This is the same test the old installer used, and it allows trailing `--as` or `--operator`.
   - Ours is removed with the host's own CLI: `claude mcp remove cafe -s user` and `codex mcp remove cafe`.
   - Anything else is reported and left alone.
3. `--dry-run` prints every step without writing anything.

`cafe skill uninstall` (new) removes the links that point at this skill and the managed rules file.

### 3.5 One-release migration surface

- **`cafe mcp` becomes a stub MCP server for one release.**
  - It exposes one tool, `cafe_removed`. The tool's description, the server instructions, and the result of a call all say: "cafe no longer runs as an MCP server. Use the `cafe` CLI (see the cafe skill). Ask the user to run `cafe skill install`, which also removes this registration."
  - A tool description is visible in every client. Whether a client shows server instructions is not verified (review M3).
  - Why a stub, not a missing command: a registered server that fails to start shows only as "failed" in the client's MCP list.
  - It is about 50 lines, in its own file, and marked for deletion next release.
- **`cafe mcp install`** prints "`cafe mcp` was removed; installing the cafe skill instead" and runs the skill install.
- **`cafe doctor`** warns when a legacy registration is present (same detection as §3.4 step 2), with `next: cafe skill install`. It also warns when a Codex home exists but the managed rule is missing. The existing skill-link check stays.

### 3.6 Skill text

- Remove "MCP" mentions.
- Add a short note, "Running cafe from an agent sandbox":
  - run each `cafe` command on its own: no pipes, no `$(…)`, no redirection;
  - quote the question;
  - put `--json` after the subcommand;
  - on EPERM, the next step is `cafe skill install` (Codex), then restart the session.
- **Clarifications.** When `ask` or `wait` prints "X needs your answer", show the question to the user and run `cafe answer` with their reply. In Codex that command asks for approval.
- **Waiting.** In Codex and Claude Code, `ask` stops waiting after 100 s without cancelling. Continue with the printed `cafe wait` command.
- **`--origin agent`.** The CLI sets it automatically in Codex and Claude Code. Pass it yourself elsewhere, for example in a Pi or OMP shell.
- Move the `--rm` and abandon-copy lines to the new commands (§3.3).

### 3.7 Not in scope

- Claude Code permission rules: Claude Code's own "always allow" already persists an approval, as it did for MCP tools.
- Pi/OMP extension tools (`cafe_ask`, `cafe_result`, …): they carry a registered Barista's identity for escalation, a different role.
- The Connector's waiter.

## 4. Data flow after the change

```
agent (Claude Code / Codex / Pi shell) --shell--> cafe CLI --HTTP 127.0.0.1 + order-owner.key--> daemon
                         (Codex: allowed out of the sandbox by <codexHome>/rules/cafe.rules)
```

There is one waiter (`follow.ts`, with the shared `order-wait` rules) and one identity (the person).

## 5. Costs and risks

- **Breaking change for existing MCP registrations.** The cafe tools disappear from Claude Code and Codex after the upgrade. The stub tells the agent why and how to fix it, `cafe skill install` removes the registration, and `cafe doctor` flags it. The owner's machine is migrated as part of this round.
- **Old MCP conversations.** Conversations started with the old MCP key drop out of the person's "your conversations" list. A follow-up cannot replace them, because replacing is limited to the requester. Their open questions still reach the person's inbox (§4.6), and cancel, stop and answer still work. Linking the old key to the person was rejected: it adds a migration path just for a history list.
- **CLI flag moves (§3.3).** Scripts that call `thread --rm` or the abandon flags break. For one release, the hidden flags fail with the new command.
- **Codex rules are documented as experimental.** If the format changes, Codex falls back to asking for approval per call. That is degraded, not broken, and the CLI's EPERM message names the cause.
- **Answer and cancel prompt in Codex.** This is deliberate (§3.4). Front-door `report` also prompts, though front doors normally use the Pi/OMP extension tools.
- **Claude Desktop chat/Cowork stay unsupported** (§2.5).
- **Size.** About −1,000 lines (mcp.ts and its tests). About +350 lines: caller defaults, command moves, rules writer, legacy detection, stub, uninstall, doctor, and their tests.

## 6. Tests

- **Rules writer:**
  - writes under `$CODEX_HOME` or `~/.codex`, and skips when there is no Codex home;
  - idempotent;
  - managed header; a foreign file is skipped, and replaced with `--force`;
  - `--dry-run` writes nothing;
  - uninstall removes only the managed file;
  - the rule text passes `codex execpolicy check` for its match and not_match lists. This runs when `codex` is installed and is skipped otherwise.
- **Legacy detection:**
  - Claude `~/.claude.json` with an ours or a foreign `mcpServers.cafe`, including a trailing `--operator`;
  - Codex via an injected runner that returns `codex mcp get --json` output;
  - removal runs only for ours.
- **`callerDefaults`:**
  - env → origin, as and wait;
  - explicit flags win;
  - `ask` sends the defaults;
  - an agent wait stops at the default without cancelling.
- **`ensureDaemon`:** the spawned environment drops the agent-host variables.
- **§3.3:**
  - `delete` and `abandon-copy` reach the same daemon routes;
  - the existing tests move to the new commands;
  - the old flags fail and name the new command;
  - `--download` refuses an existing file.
- **Stub:** `initialize` returns the migration instructions, and `tools/list` returns the one `cafe_removed` tool.
- **Doctor:** the legacy-registration and missing-rule warnings.
- **lan-https:** the MCP block is dropped; the remote CLI ask in the same test keeps the HTTPS pin covered.
- **Fixtures:** the CLI tree fixture and `scripts/test-release.mjs` anchors are updated.
- **Live:**
  - migrate the owner's Claude Code and Codex registrations;
  - Codex `codex exec -s workspace-write`, with the installed rule, runs a real `cafe ask` to completion;
  - Claude Code runs a `cafe ask` through the skill.

## Review record

**rev.1 → rev.2 (independent subagent review, "approve with changes").**
- I1: provenance and the customer name were lost. Fixed by `callerDefaults` (§3.2).
- I2: the prefix rule allowed destructive and admin flags. Fixed by moving them into their own commands, not overwriting on download, and documenting the deliberate grants (§3.3, §3.4).
- I3: a silent `answer` would let an agent answer the person's questions. Fixed by keeping `answer` and `cancel` out of the allow list (§3.4); the owner reviews this at the end of the round.
- I4: no wait budget. Fixed by the agent default of 100 s (§3.2).
- M1: the legacy match regex (§3.4).
- M2: use `codex mcp get --json` (§3.4).
- M3: the stub exposes one tool (§3.5).
- M4: delete-list additions, `scripts/test-release.mjs` and the handoff §4 lines, are folded into the plan.
- M5: old MCP conversations; the loss is stated (§5).
- M6: `report` prompts; `--json` placement (§3.4).
- M7: tests (§6).
