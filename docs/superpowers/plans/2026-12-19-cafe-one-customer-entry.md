# Plan: one Customer entry (remove `cafe mcp`)

Spec: [2026-12-19-cafe-one-customer-entry-design.md](../specs/2026-12-19-cafe-one-customer-entry-design.md) rev.2. Branch `round-160`. Each task is test-first. Run the related tests during development, and the full suite once before merge.

## Task 1: `callerDefaults` and the daemon spawn environment (spec §3.2)
- **Add to `packages/cli/src/context.ts`:**
  - `callerDefaults(env = process.env): { origin: "human" | "agent"; as: string; waitTimeoutMs?: number }`.
  - `AGENT_WAIT_MS = 100_000`.
  - `daemonSpawnEnv(env)`, which drops `CLAUDECODE`, `CLAUDE_CODE_*` and `CODEX_*`.
- **`ask` (`groups/orders.ts`):**
  - drop the commander defaults for `--as` and `--origin`;
  - resolve the explicit value, else the default;
  - `waitTimeoutMs`: an explicit `--wait-timeout` wins; when `--timeout` is given, add no default wait; otherwise use the default.
- **`wait`:** the same default wait when neither flag is given.
- **`ensureDaemon` spawn:** pass `env: daemonSpawnEnv(process.env)`.
- **Tests (`tests/caller-defaults.test.ts`):**
  - mapping and precedence;
  - a CLI-level ask against a test daemon with `CLAUDECODE=1` records `origin: agent` and `from.address` `claude-code@…`;
  - an explicit `--origin human` wins;
  - `daemonSpawnEnv` drops the agent-host variables.

## Task 2: Customer commands only read (spec §3.3)
- **`cafe delete <threadId>`:** the old `thread --rm` body, moved out of `core.ts` into a function.
- **`cafe abandon-copy [threadId] [--owned-by <host>] [--yes]`:** the old `thread --abandon-copy` and `threads --abandon-copies` bodies.
- **Old flags:** hidden options (`new Option(...).hideHelp()`) that throw `CliError("moved", "moved: use \`cafe delete <id>\`")` and the abandon-copy equivalent.
- **`--download`:** write with `{ flag: "wx" }`; on `EEXIST`, throw `file exists: <path>; choose another --out`.
- **Update the strings that name the old commands:**
  - `daemon/src/health.ts:180,197`;
  - `cli/src/groups/names.ts:106`;
  - `web/src/i18n.ts:226,915`;
  - the guides at `agents*.md:108`;
  - SKILL.md lines 115 and 116.
- **Tests:**
  - move the `--rm`/abandon assertions in `attachments`, `daemon-ownership`, `orphan-mirrors`, `health-view` and `api-routes` to the new commands;
  - the old flags fail and name the new command;
  - a download onto an existing file fails and keeps the file;
  - update the CLI tree fixture.

## Task 3: `cafe skill install|uninstall` and agent hosts (spec §3.4)
- **New module `packages/cli/src/agent-hosts.ts`** (pure, with injected `runner` and paths):
  - `codexHome(env, userHome)`;
  - `CAFE_CODEX_RULES` (exact text) and `codexRuleState(dir)`, which returns `missing | ours | stale | foreign`;
  - `writeCodexRule(dir, { force, dryRun })`, atomic, skipping identical bytes;
  - `removeCodexRule(dir)`, managed file only;
  - `legacyMcp({ userHome, runner })`, which returns `[{ host: "claude" | "codex", ours: boolean, detail }]`:
    - Claude: read `~/.claude.json` → `mcpServers.cafe`;
    - Codex: `codex mcp get cafe --json` through the runner. A missing binary or entry gives no result.
  - `removeLegacyMcp(entry, runner)`.
  - `skillLinks` plan and apply: move the existing link logic out of `groups/maintenance.ts`.
- **`maintenance.ts`:**
  - `skill install [--dry-run] [--force]` = links, Codex rule, legacy MCP removal, plus a restart note;
  - `skill uninstall [--dry-run]`.
- **Tests (`tests/agent-hosts.test.ts`):** all the spec §6 cases. Run `codex execpolicy check` on the rule when `codex` is on PATH.

## Task 4: remove MCP (spec §3.1, §3.5)
- **Delete:**
  - `packages/cli/src/mcp.ts`;
  - `tests/mcp.test.ts`, `tests/mcp-report-wait.test.ts`, `tests/mcp-install-rerun.test.ts`;
  - `mcpOwnerKey` in `context.ts`;
  - the MCP block in `tests/lan-https.test.ts` (adjust the thread count).
- **Add `packages/cli/src/mcp-retired.ts`:** the stub server with the one `cafe_removed` tool, for one release. Point `cafe mcp` at it.
- **`cafe mcp install`:** print the removal line and call the shared skill-install function.
- **`doctor.ts`:** a legacy-registration check and a Codex rule check, both with `next: cafe skill install`. Add tests in `tests/doctor.test.ts` with an injected runner.
- **Elsewhere:**
  - `init.ts:228` and `program.ts:43` hints → `cafe skill install`;
  - `scripts/test-release.mjs` MCP anchors → the stub's `initialize`;
  - CLI tree fixture;
  - comments in `order-wait.ts`, `artifacts.ts` and `version.ts` that name MCP;
  - `tests/order-wait-contract.test.ts` wording.
- **Test:** `tests/mcp-retired.test.ts` checks `initialize` (instructions), `tools/list` and `tools/call`.

## Task 5: skill and docs (spec §3.6)
- **`skills/cafe/SKILL.md`:**
  - the sandbox note;
  - clarifications;
  - waiting;
  - `--origin` automatic;
  - the new commands;
  - remove MCP.
- **Elsewhere:**
  - `docs/guides/agents.md` and `agents_zh.md`: the Customer section becomes one path (`cafe skill install`);
  - README and README_zh, GLOSSARY and GLOSSARY_zh, CONTRIBUTING and CONTRIBUTING_zh, network guides;
  - handoff §4: the MCP lines and the "never unify" sentence;
  - one-person spec §4.6: add a note that the MCP key is retired.

## Task 6: verify, merge, push, live
- **Checks:** full suite (search the log for `Unhandled`), `typecheck`, web check and build, `routing:eval`, `test:release`.
- **Merge and push:** merge `round-160` into `main` locally, then push `origin main`; check CI.
- **Restart and migrate:**
  - restart the daemon;
  - `cafe skill install` on the owner's machine, which migrates the Claude Code and Codex MCP registrations;
  - `cafe doctor`.
- **Live check:**
  - real Codex `codex exec -s workspace-write` runs `cafe ask` against a headless Barista, under the installed rule (paid; small);
  - Claude Code runs `cafe ask` through the skill.
