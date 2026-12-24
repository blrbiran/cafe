# cafe — handoff

Read this document first if you are taking over cafe. It records what exists, why it is that way, how to run and test it, what is waiting on the user, and the traps already found. Vocabulary is in [`GLOSSARY.md`](../../GLOSSARY.md). Architecture decisions are in [`docs/adr/`](../adr/). Feature specs are in [`docs/specs/`](../specs/). See §5 first for the newest batch. Usage is in [`README.md`](../../README.md) and [`skills/cafe/SKILL.md`](../../skills/cafe/SKILL.md).

> Start with the newest entry in §5 and the rule files listed in §4 for the area you will change. Run `git status --short --branch` and `git log --oneline -5` to establish the checkout and recent commits. Run `cafe daemon status` separately to check the process that is serving requests.

## 1. What cafe is

cafe is an agent network. A message (an **Order**) is routed to the agent or agents best placed to answer it (**Baristas**). The design borrows from DNS.

- Each machine (**Host**) runs one **Daemon**. One of them is the **Root Daemon**, shown as "中心节点 / Hub" in the UI.
- The Root holds the authoritative **Registry** of all agents and replicates it to every Daemon.
- The Daemon where an Order starts makes the **Routing Decision**:
  - When `router.model` is set, a pi-SDK LLM decides; otherwise keyword rules decide (CJK text is split into bigrams).
  - Recent declines are a **weak hint** (`router.learn`, default on): they only reorder Baristas that tie on the description. See `docs/specs/v2-1-routing-hints.md`.
  - With no clear owner, the rules and LLM routers ask at most **3 candidates (top-k)**, not everyone; a question with two separable owners is multicast. `cafe ask --broadcast` (Web "ask everyone") is the only path to a full broadcast. A multicast/broadcast Thread closes `graceMs` (default 2 s) after the first final answer and marks silent targets **skipped** (`order.declined` + `unavailable`). Rules stem English plurals and weight action/specific words (`README` → docs). See `docs/specs/v4-4-routing-accuracy.md`.
  - An explicit address skips routing (`--to`). A **Follow-up** goes to whoever already answered in that Thread.
- While the Root is online, every Order goes through it (ADR-0001), so the Root's web UI shows all traffic. **While the Root is offline, cross-host Orders go over a direct Daemon-to-Daemon link** and are backfilled to the Root when it returns (ADR-0004).
- On a LAN a Daemon without `root` finds the Root over mDNS. `cafe daemon install` gives autostart (launchd / systemd --user).
- Daemons exchange their protocol version in `initialize` (`PROTOCOL_VERSION` in `packages/protocol/src/version.ts`). A different one is refused with `protocol_mismatch`; all machines of a network upgrade together, and a child follows its hub's release by itself. Rules: [`rules/core.md`](rules/core.md) and [`rules/lifecycle.md`](rules/lifecycle.md). Published as the npm package `@blrbiran/cafe` (command `cafe`).
- **Transport security (v4-6 #61).** `security.mode: tls` is the default. A Root generates a CA once (`~/.cafe/tls/ca.crt` + `ca.key` 0600) and each Daemon presents a leaf signed by it on `security.tls.port` (default **4778**); plaintext **4777** keeps serving the Web UI and loopback. Verification is fail-closed (no plaintext fallback); the CA fingerprint is the trust anchor, and every Daemon link checks the **exact SAN** plus the per-peer **Host ID + key fingerprint binding recorded at enrolment** (`linkOptions`). The address-keyed leaf TOFU pin (`security.tls.pins`, `cafe host pin`, `/api/tls/pins`) was removed in Round 94 (#319 v10 B2); an old config.yml still loads and the key is ignored; **`root:` is the Root's main address** — a child learns the TLS port from public `GET /api/tls`, does not dial the Root at all until it has joined (enrolment retries 5 s→5 min), and on a TLS network every Daemon address is `wss://<host>:<tls port>` (v4-6 §10.3); `caFingerprint` authenticates the trust anchor at enrolment (TOFU, `cafe connect --ca-fingerprint`). `cafe root show` prints the fingerprint; `cafe daemon renew-cert` reissues a leaf on demand, and a leaf is also renewed automatically before expiry (inside 21 days, checked every 5 min while running, which also reissues when a local address is missing from the SAN — #91).
- Ways to be a Barista: pi with the cafe extension (TUI or headless `pi --mode rpc`, supervised by the Daemon); the same extension inside **oh-my-pi** (`--agent omp`); **native Codex / Claude Code** (`cafe barista start --agent codex|claude`, a **Bridge** process supervised by the Daemon, read-only by default, follow-ups continue the same Codex thread / Claude session; ADR-0005); `cafe serve --exec/--preset claude|codex` for any prompt-in / answer-out command (no session); **a running Claude Code session** (the cafe Claude Code plugin, a mod, installed with `cafe claude install`; ADR-0006; the plugin's `/cafe-barista off|on` pauses/resumes, while `/cafe` is the Customer command) and **a running Codex session** (`cafe barista start --agent codex --tui`, Orders go into the session's queue; ADR-0006).
- Ways to be a Customer: any agent, the `cafe` CLI plus the cafe skill (`cafe skill install` also writes Codex's sandbox rule; **`cafe mcp` was retired in Round 160 and removed in Round 161**), the web UI, or **`cafe connector`** (out-of-process platform connectors; the SDK, supervisor and a mock connector are implemented, Discord is the first real platform).
- First use: `cafe init` writes a commented `.cafe` (interactive or `--yes --name …`), `cafe extension install` puts the extension into pi's settings and links it with omp, `cafe doctor` checks daemon / identity / extension / skill / router / root and prints the next command. `cafe config get` prints `(not set)` for unset known keys and fails for unknown ones.
- Display names: `cafe host rename|alias`, `cafe agent rename|alias`, `cafe daemon rename` (Root). Internal `host` / `agentId` / Address never change; old names become aliases (ADR-0007). `knownDaemons` is written only after the Root can reach the child (prevents Docker-internal IPs).
- Routing control: `cafe router models|set|status|apply`; `router.model` can be switched and cleared on a running daemon, unknown models are rejected and rolled back. `router.timeoutMs` (10 s) and `router.concurrency` (2) bound the LLM. `cafe daemon restart` applies restart-required config; `cafe config set` says whether a change was applied or needs a restart.
- A Thread holds several turns. A Barista can decline ("不归我管"). Operational declines carry `unavailable` and do not count against a topic. Heartbeats renew the liveness lease. A unicast Order also has a 10-minute default deadline, which an explicit `deadlineMs` can override. See §5 for CLI wait and cancellation behavior.
- **Attachments (v4-1 phases 1 and 2)** support Orders and replies across Hosts. Blobs live under `CAFE_HOME/artifacts/<threadId>/`. Use `cafe ask --attach`, `cafe reply --attach`, `cafe thread --download`, or the Web composer. Bridge/serve replies can declare files with `CAFE_ATTACH:`. Reply pulls can retry when the Customer comes back online. Limits are `attachments.maxMb|threadMaxMb|maxCount` (25/100/10). **Pass only local paths to a Barista.** See [`v4-1-attachments.md`](../specs/v4-1-attachments.md).
- **Provenance**: an Order records `origin: human | agent` and, for relays, `via: { id?, address, name? }`. Web sends `human`; the CLI defaults to `agent` inside Codex/Claude Code (`callerDefaults`, Round 160) and `human` elsewhere, with `--origin`/`--via` overriding; a registered Agent asking over RPC is `agent` automatically. The Thread title stays on the **first** question; `summaryTurn` no longer follows follow-ups. Threads created before this batch have no `origin`/`via` (the UI shows nothing).

## 2. Code map

[`code-map.md`](code-map.md) lists every package and file with its job. Read the part you are about to change.

## 3. Run / verify

```bash
npm install
npm run typecheck          # use the npm script, NOT `npx tsc` (see traps)
npm test                   # vitest; about 3,250 tests in two projects (in-process, then process); `npx vitest run` is the same isolated run
npm run routing:eval       # offline rules eval: 74 cases, no model cost
npm run check --workspace @cafe/web && npm run build:web
npm run test:claude-plugin # claude plugin validate + claude plugin test (needs Claude Code ≥ 2.1.3xx on PATH, see traps)
npm run test:release       # only when packaging/paths changed; ~1 min, no model
```

The same gate runs in CI (`.github/workflows/ci.yml`) on every push/PR: typecheck, the full test
suite, `routing:eval` (rules only), web check + build, and `test:release`. The Claude plugin test is a
separate job with a pinned Claude Code; it needs no login. The `native-service` job (Round 164)
runs `node scripts/check-native-service.ts --real-service` on `macos-15-intel` and `ubuntu-latest`: the real
`cafe daemon install/stop/start/restart/uninstall` against launchd and systemd --user, judged by
launchctl/systemctl. It uses the production job name, so it refuses to run where a cafe service exists;
never run it on the user's Mac. Locally it runs in the OrbStack VM `round128-native-check`; for macOS push
a branch and use `gh workflow run ci --ref <branch>` (the workflow has `workflow_dispatch`).

Scratch home for experiments (never touch the user's `~/.cafe`); turn discovery off so it does not answer on the LAN:

```bash
export CAFE_HOME=$(mktemp -d); printf 'port: 47821\nhost: test\nmode: root\ndiscovery: false\n' > $CAFE_HOME/config.yml
```

Tests run with `CAFE_DISCOVERY=0` (vitest.config.ts); `tests/discovery.test.ts` opts back in on a private service name.

Real checks done so far: Network-page version banner checked in a browser (Root 0.1.1 + child started with version 0.1.0); pi TUI (tmux) and headless; `claude -p` via `cafe serve --preset claude`; **omp 18.17.0 real Q&A** (headless answer, follow-up to the same Barista, Order shown in omp's TUI as `☕ Order from …`; ~$0.11); **`cafe daemon install` on the user's Mac** (launchd runs the Root now; `kill -9` → relaunched, `cafe daemon stop` → stays stopped, `cafe daemon start` → kickstarts the service, the pi TUI Barista reconnects); `scripts/sim-hosts.sh` all six steps pass; the packed `@blrbiran/cafe` tarball installed into a temp prefix passes a smoke test (web, serve, headless pi with the bundled extension, skill install, LLM router from the optional dependency); web UI for the routing-hint display checked in a browser against a scripted scenario. **v3-1 (no model cost):** the real `codex app-server` (codex-cli 0.170.0) driven through `CodexEngine` with the ccloop codex-qa mock Responses model and an isolated `CODEX_HOME`: fresh turn, follow-up, `thread/resume` in a new process, unknown thread → new thread, `turn/interrupt` (scripts were in the session scratchpad; recipe in `docs/specs/v3-1-native-codex-claude.md`). Real `claude` 2.1.327 accepts every flag the Bridge passes and prints `No conversation found with session ID` for a missing session. **Real-model Bridge Q&A (2026-11-19, approved):** Claude 2.1.327 (local login) and Codex 0.170.0 (the user's provider `group/smart`), each in a scratch `CAFE_HOME`: answer, follow-up continues the same session, cancel (no leftover process; the next question still works), an edit request refused in read-only mode (file hash unchanged). Codex also resumed its thread after a Barista restart; a Codex usage-limit error became an `unavailable` decline. `cafe mcp` over stdio answered `cafe_ask` + a follow-up from the Codex Barista; the user ran `cafe mcp install` and this Claude Code session loads the `cafe` tools (`cafe_agents` lists the user's `cafe#1`). v3-2 agent-kind tags checked in a browser (Agents page, conversation page). **v3-1 phase 2 (no model cost, 2026-11-19):** a real Claude Code 2.1.328 TUI in tmux with `--plugin-dir`, an isolated `CLAUDE_CONFIG_DIR` and a fake Anthropic API (answer, follow-up, `CAFE_DECLINE`, cancel, `/cafe off|on`, `/exit` cleanup); a real Codex 0.170.0 TUI (`--no-daemon`, like cmux) with the ccloop mock model and an isolated `CODEX_HOME`, driven through `cafe barista run --agent codex --tui` (answer ~6 s, follow-up, 120 s withdraw). Recipes and findings in the phase-2 section of `docs/specs/v3-1-native-codex-claude.md`. **No real-model run of phase 2 yet.** The user allows real-model tests with their pi model (`magpie/group/smart`), a few prompts each, but **every new paid run needs its own approval**.

## 4. Decisions you must not silently undo

The rules live in one file per subject, each with its decisions and the traps already found there. Before you change an area, read its file. A new lasting rule goes into the matching file, stated once.

- [Protocol, storage and event log](rules/core.md)
- [Hosts, TLS, joining and links](rules/network.md)
- [Daemon lifecycle, updates and autostart](rules/lifecycle.md)
- [Orders, routing, clarifications and reports](rules/orders.md)
- [Teams, observers and channels](rules/teams.md)
- [Agent runtimes, CLI, Web and connectors](rules/clients.md)
- [Tests, release checks and docs](rules/testing.md)

## 5. Waiting on the user (start the next session here)

**Dogfooding issue handoff.** At the end of each session, include recommendations for the external dogfooding ledger in this handoff and in the user-facing summary. For each issue, give its ID, the suggested status or revised acceptance criteria, and the evidence from the current code, tests, or reproduction. Name any acceptance checks still pending. Format retest recommendations as a plain-text list that is easy to copy. Avoid Markdown tables for these recommendations in both the handoff and the user-facing summary. The user forwards these recommendations to the tester, who can verify them and update the ledger. Treat the external ledger as read-only unless the user separately requests an edit.

**Keep this section to the newest round.** When a round ends, move the previous newest round to the top of [`history.md`](history.md) (newest first, append-only) and write the new one here. Rules that must outlive a round go into the matching [`rules/`](rules) file, never only into a round entry.

### Round 187 — 只读在进程内生效，升级后会话自己换新版本

**接续入口。** 开工前用 `git log --oneline -5`、`gh run list -L 3` 和 `npm view @blrbiran/cafe version` 看当前状态。

1. 测试者按下面的台账建议复验；有新问题先修。
2. 用户可见的改动攒在 [`docs/releases/next.md`](../releases/next.md)。不要主动改版本号、打 tag 或提议发版。

npm 上是 0.3.0，本轮改动不在其中。协议 11、schema 15，本轮未变。未修改外部台账，未调用付费模型。

**只读的 pi/oh-my-pi 成员（[设计](../superpowers/specs/2026-12-24-cafe-read-only-enforced-in-worker-design.md)）。** 以前启动前先试跑一个副本，看它的工具表；真正的成员并不受约束，oh-my-pi 会连上个人配置里的 MCP 服务，能写东西。现在由成员进程里的扩展拦下名单以外的每次调用，试跑整个删除。忙的机器上成员不再晚几分钟上线。只读的 Codex 和 Claude 也不再加载个人配置里的 MCP。`cafe serve --preset codex` 做不到这一点，指南已写明。

**升级后会话自己换新版本（[设计](../superpowers/specs/2026-12-24-cafe-sessions-replace-themselves-design.md)）。** 本机 daemon 拒绝会话时带上自己的协议号；比会话的新，就说明本机已有新代码。Claude Code 的 session-host、`cafe serve`、前台 `cafe barista run` 在原进程里换成新代码，pi 空闲时重新加载扩展，对话都保留。oh-my-pi 做不到，只提示人重启。规则在 [`rules/clients.md`](rules/clients.md)。

**CI。** Claude 插件测试以前因为缺命令一直没有真正运行，现在装固定版本后运行。GitHub Actions 升到当前版本。CI 机器没有 pi/omp，发布冒烟测试在那里明确跳过真实运行时的 3 个用例并打印 `skip`，所以它们只在本机验证。测试用的空闲端口统一由 `tests/harness/ports.ts` 分配，避开系统自动分配的范围。

**评审。** 两份设计各由独立评审看过；代码评审查出 3 处要紧的问题，都在“新代码第一次连接失败”的路径上（daemon 还没起来、回退到旧版本、尝试次数用完），以前会让会话退出或不再重连，现在都会继续重连，并各有测试。全量测试还查出一处本轮引入的回归（PATH 里含 `链接/..` 时找不到 omp），已修。

**验证。** 全量测试 3277 通过、4 跳过、0 失败；发布冒烟测试、Claude 插件测试、路由评测 74/74、Web 检查、类型检查通过。没有改复制和存储，所以没跑多机压力和页面写入量。 真实进程走过：session-host 和 serve 被拒后在同一 PID 里恢复并回答问题；本机安装的 pi 1.7.0 从旧协议的扩展自动加载新扩展，没有触发模型；pi 与 omp 19.4.1 的只读成员调用写工具和 MCP 工具都无效，可写成员同样的调用有效（本地假模型，不花钱）。没有实测：真实的 Claude Code 界面里跨版本更换；两台真实机器。

**需要人处理。**

- 用 0.3.0 或更早版本打开的 pi、oh-my-pi、Claude Code 会话要最后手动重启一次，它们没有自动更换的代码。
- 两台真实机器上从 0.2.0 自动跟随升级到 0.3.0，仍未验证。
- 外部台账缺两个归档文件，见下面的说明。
- 是否删除已合并的本地分支 `round-187` 和工作目录 `cafe-round-187`。

**给台账维护者（只读，以下是建议；Round 186 的建议除 #482 外仍有效，见 [`history.md`](history.md)）。**

```text
新增一条｜建议 P1，标题“只读的 oh-my-pi 成员能调用个人配置里的 MCP 工具”。已修，未发布。复验：在 oh-my-pi 的个人配置里放一个能写文件的 MCP 服务，向只读成员提问并要求调用它，应被拒绝，文件不出现；同一成员改成 access: write 后可以调用。
新增一条｜建议 P2，标题“机器忙时只读成员要几分钟才上线”。已修，未发布：启动前的试跑已删除。复验：机器繁忙时 team start，成员上线时间应与可写成员相近；cafe barista list --json 里不再有 probeCode、probeRetries、probeRetryLimit。
新增一条｜建议 P1，标题“升级后已打开的会话一直连不上，要人重启”。已修，未发布，omp 除外。复验要等下一次协议变化：升级后不重启，空闲的 pi 和 Claude Code 会话应自己恢复，对话保留；oh-my-pi 的状态栏应提示重启。用 0.3.0 或更早版本打开的会话仍需手动重启一次。
#482｜不改，不值得做。旧统计约 12-25 过期，之后看一次 cafe stats，旧行消失即可关闭。
台账文件｜目录里缺 issue-20261119.archive.md 和 expunged-closed-20261221-r198.md，所以 issuemd check 报 W278、W291、W287。如果你有，请放到台账同一目录一起提交；如果确实丢了，先运行 issuemd sync issue-20261119.md --archive-lost --dry-run 预览再决定。
```

Earlier rounds (Round 186 and before) are in [`history.md`](history.md), newest first; search it, do not read it whole.

## 6. Two-machine test (the user runs this)

A real two-machine run already happened on 2026-11-19 (Mac Root + ssh1 Docker child); it produced dogfooding #25/#29, both fixed in 0.1.3. Re-run this checklist after the fixes when convenient.

1. **Root A**: `cafe daemon start --root`; ports 4777 and 4778 reachable on the LAN/tailnet.
2. **B**: install the same version as A. On A run `cafe host invite`, then run the `cafe connect` command it prints on B. Steps: [`docs/guides/network.md`](../guides/network.md).
3. On B start a Barista in a dir with `.cafe`: `cafe serve --preset claude --dir <dir>`, `cafe barista start --dir <dir>` or `--agent omp`.
4. On A's UI (`http://<A-ip>:4777/`, remote browsers need `?token=`): Network shows B online with its version (no banner if both run the same release); Agents shows B's Barista with "近 7 天" counts; `cafe ask` from A is answered by B and shows on both UIs; a follow-up goes back to the same Barista.
5. Failure cases:
   - **Stop A** with a third machine C (or two child daemons): a question from C to B's Barista still gets answered (direct link). Start A again: C reconnects and A's UI shows that conversation (backfill).
   - Stop A and B: a question from C fails with "中心节点和对方机器都连不上" (`root_unreachable`).
   - Change A's IP and restart A: A dials back `knownDaemons`; else `cafe root set <new-ip>:4777` on B.
   - Restart B's daemon mid-question: recovers or fails cleanly, no duplicate pi workers.
   - `cafe daemon install` on B, reboot or `kill -9` the daemon: it comes back; `cafe daemon stop` keeps it stopped.
6. Logs under `CAFE_HOME` (`~/.cafe` by default): `daemon.log` is timestamped and capped, `daemon.log.1` holds the prior rotation, and `logs/barista-*.log` holds worker output. New service definitions send raw startup output to `daemon.stdout.log`. An existing service definition may still point at `daemon.log`.

## 7. Backlog after v2

Each line was checked against the code in Round 183; what is finished is described in [`code-map.md`](code-map.md) and the rule files, not here. Nothing below is planned until someone needs it.

- **Web list virtualization and snapshot paging**: measured and deliberately not done (2026-12-21; `scripts/perf-read.ts`). At 20,000 Threads the first screen takes 0.87 s with no long task. Do it when a real Home shows a long task over ~100 ms or a person reports lag.
- **A real Discord end-to-end run** needs the owner's bot token and the Message Content intent; the connector itself (attachments, nonce dedup, supervisor) is done and tested with a fake platform.
- **Update**: canary or staged roll-out and Windows are not supported; `cafe daemon restart` still stops and starts instead of using `execve`.
- **Attachments**: no pull-later queue for a Customer that is offline.
- **TLS**: leaves are RSA-2048 (`node-forge` 1.x cannot generate EC keys).
- **Web**: routing `confidence` is not shown, and there is no routing-quality view (`cafe stats` and `docs/eval/` have the numbers); a Claude session that ran `/cafe off` just leaves the network, it is not shown as paused.
- **Codex `--tui`** agents poll `thread/turns/list` about once a second instead of using the shared app server's live events.
- **More than two daemon levels** (hub and child): not started.

## 8. Traps already found

They are in the subject files listed in §4. Shell, test and tooling traps are in [`rules/testing.md`](rules/testing.md); read that one before you run anything.

## 9. Working with this user

- They write in Chinese; answer in Chinese. They decide quickly when given numbered questions with a recommended answer (last used number: **Q135**). On 2026-11-24 night they approved the Web small fixes (#63/#74/#64) directly and asked that the session finish every non-blocking task, report review items at the end, and hand off; do not wait on them for anything that does not need a person. On 2026-11-20 they approved #20 Q1–Q4, #27 Q1–Q5 and #28 Q1–Q4 (Discord), accepted a brief stop for upgrades, deferred read-only tokens, and required that **large attachment contents never be put into an agent's context automatically**. On 2026-11-21 they asked for **one intuitive `/cafe` entry across Claude/pi/omp** and for the inconsistent group to be renamed: the Customer command is `/cafe` everywhere; the Claude plugin's session pause/resume moved to `/cafe-barista`.
- New feature areas: go through the decisions first; small fixes go straight ahead. When they are away, follow the recommendations, keep going on what does not need them, and list the review items at the end.
- Commit when asked (or at the end of an away batch they asked to hand off), with a stat or diff shown first; messages end with the Co-Authored-By line.
- Restart their daemon yourself after daemon / web changes (section 8). Publishing to npm and changing their Claude / Codex config stay with them.
- UI prototypes are Claude artifacts: v1 https://claude.ai/artifact/JQDywMh5YuYWsT7yaMXtSK, routing-history display https://claude.ai/artifact/JJit3GCxiQZUypYVWZFxFg (approved: Q51–Q53 as recommended), older threads + search https://claude.ai/artifact/ARjRg8XRAdsx44YSdYehvZ (approved: Q67–Q68 as recommended), versions https://claude.ai/artifact/SVLEJhirFrxq7ugMipjeiZ (Q71 A, implemented), agent kinds https://claude.ai/artifact/X3F3dx2PtBQf3R5HwsiRL5 (Q81–Q83 as recommended, implemented). Artifacts are unavailable under `ANTHROPIC_AUTH_TOKEN`; the v3-3 workbench used a local prototype instead: [`docs/prototypes/web-workbench-2026-11-19.html`](../prototypes/web-workbench-2026-11-19.html) (Q101–Q107, implemented).

**Suggested skills for the next agent** (call via Skill): `superpowers:systematic-debugging` and `superpowers:test-driven-development` for anything the tester reopens; `superpowers:using-git-worktrees` before a round of changes; `superpowers:verification-before-completion` before a merge or a release; `issuemd` to read the external ledger (read-only); `cafe` for live network diagnosis; `playwright` for browser regressions; `superpowers:brainstorming` for a new feature area.
