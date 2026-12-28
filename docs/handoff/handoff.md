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
- Ways to be a Barista: pi with the cafe extension (TUI or headless `pi --mode rpc`, supervised by the Daemon); the same extension inside **oh-my-pi** (`--agent omp`); **native Codex / Claude Code** (`cafe barista start --agent codex|claude`, a **Bridge** process supervised by the Daemon, read-only by default, follow-ups continue the same Codex thread / Claude session; ADR-0005); `cafe serve --exec` for any prompt-in / answer-out command of your own (no session); **a running Claude Code session** (the cafe Claude Code plugin, a mod, installed with `cafe claude install`; ADR-0006; the plugin's `/cafe-barista off|on` pauses/resumes, while `/cafe` is the Customer command) and **a running Codex session** (`cafe barista start --agent codex --tui`, Orders go into the session's queue; ADR-0006).
- Ways to be a Customer: any agent, the `cafe` CLI plus the cafe skill (`cafe skill install` also writes Codex's sandbox rule; **`cafe mcp` was retired in Round 160 and removed in Round 161**), the web UI, or **`cafe connector`** (out-of-process platform connectors; the SDK, supervisor and a mock connector are implemented, Discord is the first real platform).
- First use: `cafe init` writes a commented `.cafe` (interactive or `--yes --name …`), `cafe extension install` puts the extension into pi's settings and links it with omp, `cafe doctor` checks daemon / identity / extension / skill / router / root and prints the next command. `cafe config get` prints `(not set)` for unset known keys and fails for unknown ones.
- Display names: `cafe host rename|alias`, `cafe agent rename|alias`, `cafe daemon rename` (Root). Internal `host` / `agentId` / Address never change; old names become aliases (ADR-0007). `knownDaemons` is written only after the Root can reach the child (prevents Docker-internal IPs).
- Routing control: `cafe router models|set|status|apply`; `router.model` can be switched and cleared on a running daemon, unknown models are rejected and rolled back. `router.timeoutMs` (10 s) and `router.concurrency` (2) bound the LLM. `cafe daemon restart` applies restart-required config; `cafe config set` says whether a change was applied or needs a restart.
- A Thread holds several turns. A Barista can decline ("不归我管"). Operational declines carry `unavailable` and do not count against a topic. Heartbeats renew the liveness lease. A unicast Order also has a 10-minute default deadline, which an explicit `deadlineMs` can override. See §5 for CLI wait and cancellation behavior.
- **Attachments (v4-1 phases 1 and 2)** support Orders and replies across Hosts. Blobs live under `CAFE_HOME/artifacts/<threadId>/`. Use `cafe ask --attach`, `cafe reply --attach`, `cafe thread --download`, or the Web composer. Bridge/serve replies can declare files with `CAFE_ATTACH:`. Reply pulls can retry when the Customer comes back online. Limits are `attachments.maxMb|threadMaxMb|maxCount` (25/100/10). **Pass only local paths to a Barista.** See [`v4-1-attachments.md`](../specs/v4-1-attachments.md).
- **Provenance**: an Order records `origin: human | agent` and, for relays, `via: { id?, address, name? }`. Web sends `human`; the CLI defaults to `agent` inside an agent's shell (`callerDefaults`) and `human` elsewhere, and the daemon fills in `via` from the calling process (Round 189), with `--origin`/`--via` overriding; a registered Agent asking over RPC is `agent` automatically. The Thread title stays on the **first** question; `summaryTurn` no longer follows follow-ups. Threads created before this batch have no `origin`/`via` (the UI shows nothing).

## 2. Code map

[`code-map.md`](code-map.md) lists every package and file with its job. Read the part you are about to change.

## 3. Run / verify

```bash
npm install
npm run typecheck          # use the npm script, NOT `npx tsc` (see traps)
npm test                   # vitest; about 3,500 tests in two projects (in-process, then process); `npx vitest run` is the same isolated run
npm run routing:eval       # offline rules eval: 74 cases, no model cost
npm run check --workspace @cafe/web && npm run build:web
npm run check:web          # the page against a real daemon in headless Chromium, ~10 s; build:web first
npm run test:claude-plugin # claude plugin validate + claude plugin test (needs Claude Code ≥ 2.1.3xx on PATH, see traps)
npm run test:release       # only when packaging/paths changed; ~1 min, no model
```

The same gate runs in CI (`.github/workflows/ci.yml`) on every push/PR: typecheck, the full test
suite, `routing:eval` (rules only), web check + build, and `test:release`. `check:web` is
the job `web-page`. The Claude plugin test is a separate job with a pinned Claude Code; it needs no login. The `native-service` job (Round 164)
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

Real checks done so far: Network-page version banner checked in a browser (Root 0.1.1 + child started with version 0.1.0); pi TUI (tmux) and headless; `claude -p` via `cafe serve --preset claude`; **omp 18.17.0 real Q&A** (headless answer, follow-up to the same Barista, Order shown in omp's TUI as `☕ Order from …`; ~$0.11); **`cafe daemon install` on the user's Mac** (launchd runs the Root now; `kill -9` → relaunched, `cafe daemon stop` → stays stopped, `cafe daemon start` → kickstarts the service, the pi TUI Barista reconnects); the packed `@blrbiran/cafe` tarball installed into a temp prefix passes a smoke test (web, serve, headless pi with the bundled extension, skill install, LLM router from the optional dependency); web UI for the routing-hint display checked in a browser against a scripted scenario. **v3-1 (no model cost):** the real `codex app-server` (codex-cli 0.170.0) driven through `CodexEngine` with the ccloop codex-qa mock Responses model and an isolated `CODEX_HOME`: fresh turn, follow-up, `thread/resume` in a new process, unknown thread → new thread, `turn/interrupt` (scripts were in the session scratchpad; recipe in `docs/specs/v3-1-native-codex-claude.md`). Real `claude` 2.1.327 accepts every flag the Bridge passes and prints `No conversation found with session ID` for a missing session. **Real-model Bridge Q&A (2026-11-19, approved):** Claude 2.1.327 (local login) and Codex 0.170.0 (the user's provider `group/smart`), each in a scratch `CAFE_HOME`: answer, follow-up continues the same session, cancel (no leftover process; the next question still works), an edit request refused in read-only mode (file hash unchanged). Codex also resumed its thread after a Barista restart; a Codex usage-limit error became an `unavailable` decline. `cafe mcp` over stdio answered `cafe_ask` + a follow-up from the Codex Barista; the user ran `cafe mcp install` and this Claude Code session loads the `cafe` tools (`cafe_agents` lists the user's `cafe#1`). v3-2 agent-kind tags checked in a browser (Agents page, conversation page). **v3-1 phase 2 (no model cost, 2026-11-19):** a real Claude Code 2.1.328 TUI in tmux with `--plugin-dir`, an isolated `CLAUDE_CONFIG_DIR` and a fake Anthropic API (answer, follow-up, `CAFE_DECLINE`, cancel, `/cafe off|on`, `/exit` cleanup); a real Codex 0.170.0 TUI (`--no-daemon`, like cmux) with the ccloop mock model and an isolated `CODEX_HOME`, driven through `cafe barista run --agent codex --tui` (answer ~6 s, follow-up, 120 s withdraw). Recipes and findings in the phase-2 section of `docs/specs/v3-1-native-codex-claude.md`. **No real-model run of phase 2 yet.** The user allows real-model tests with their pi model (`magpie/group/smart`), a few prompts each, but **every new paid run needs its own approval**.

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

### Round 200 — 已回应不等于已交付

**接续入口。** 用 `git status --short --branch`、`git log --oneline -5`、`gh run list -L 3` 看源码和 CI；`cafe daemon status` 单独查实际进程。源码协议 15、schema 15；协议变化来自 team start 预演请求和任务读取契约。没有改 npm 版本、打 tag 或发版。外部台账只读，截止核对有 #570–#580 未决；旧归档仍未随副本过来（W294）。

**本轮改动。**

- #573/#575：父 Order 保持按执行回合关闭。汇总要覆盖子任务的结果，不只覆盖派单；早报保留但不能结束等待，缺证据时不能声称已交付。CLI 列表和 `thread` JSON 给 `shownStatus`，原 `status` 和筛选含义不变。pi/omp 的报告绑定正在处理的唤醒，而非最新到达的消息，显式错配被拒绝。规格与计划：[规格](../superpowers/specs/2026-12-28-cafe-result-delivery-design.md)、[计划](../superpowers/plans/2026-12-28-cafe-result-delivery.md)。
- #578/#580/#577：成员名在前，角色和团队是辅助。子任务有状态徽章和计数，只数有对应证据的结果；历史关闭不等于完成。侧栏保留已停团队、本机主动停止后台成员有标识，不用在线数猜状态。
- #571/#572：`team start --dry-run` 走 daemon 的启动检查，不启动 daemon、不发布名册、不启动成员；人读文本与 JSON 分开，权限提示限本次选中成员、判定仍用完整名册。
- #576：只在明确的输出预算耗尽证据上给建议，不把供应商原文写入会话。#579：独立子片可滚动进入评审、测试，合并态仍重测；不引入调度器和自动合并。

**验证与待审。** 规格与代码分别由独立 subagent 核对；评审驱动增加了跨父单唤醒、错配目的、确认后重报、缺子单证据和 Web 混合成员状态用例。首轮全量有 7 项稳定失败，已针对接口判据、快照和运行行为处理，相关 173 项复跑通过。全量复跑首遍 3498 通过、4 跳过、1 条 `release-route` 检出指纹拒绝，隔离重跑通过，门禁退出 0；不要在这个检查运行时更新检出。Web 真浏览器 10 项、离线路由 74/74、发布包冒烟（含真实 pi/omp、两 Home 入网）通过；另用真实 headless Pi + 本地脚本模型核对双子单（一成功一失败）、原 Order 日志里的唯一汇总和 CLI wait 输出。没有付费真跑。设计上继续区分「等待终止」与「任务终止」，保留已有命令退出码；按精确 Order 在本机证据缺失时保守显示未知，不重建所有被改绑的旧子轮。异机时钟与部分历史的现场覆盖仍有限。

**未做、需要人处理。** 真实 Discord 需要在维护者的机器上授权，以测试 bot 和 Message Content intent 验证原频道回帖、重连及去重；之后再考虑第二个平台。实体机三项见 §6。测试者那次编排器未交汇总的现场日志仍待核对；隔离用例能证明明确提交不串单，不能证明模型一定调用工具。维护者要求通过本机测试和 CI 后升级本机 daemon。部署与源码状态分开核对：先确认没有正在执行的 Order、备份，再重启，查协议、Web、成员重连和 doctor；其它 Host 一起升级。

**部署阻塞。** Round 200 已合入本地 `main`；推送被自动权限检查拒绝，理由是待推历史可能包含私有试用反馈。相关私有记录仅保留在本地，不在本页展开。不要绕过检查重推：先由维护者复核待推提交，再决定如何发布。远端没有更新，未触发本轮 CI；本机 daemon 未备份、未重启，仍在协议 14。CI 通过后再核实活动、备份、重启，并检查成员和 Web。

**给台账维护者（只读，以下是复验建议）。**

```text
#570｜延期。先做维护者机器上的真实 Discord 验证，再按具体第二个平台抽共性；本轮不加平台。
#571、#572｜建议源码复验后关闭。`team start <成员> --dry-run` 对照纯文本/JSON，确认只提示选中成员，名册漂移时拒绝且没有副作用。
#573｜建议部分解决。复验两子单先后结束、早报后同文重报、重新派工、交错唤醒和显式错配；待用真实编排器确认最后一次唤醒是否会主动交汇总，跨 Host 及改绑的历史证据不全时保留未知。
#574｜建议不做。`team paths [rosterDir]` 已明确，省略参数列本机授权；不另造目录别名。
#575｜建议源码复验后关闭。对同一排队 Thread 核对列表与详情 JSON 的 shownStatus=queued、原 status=working；working 筛选仍包括排队。
#576｜建议源码复验后关闭。回放有明确推理耗尽证据的错误应给调整建议；单纯空回复不猜原因，日志原文不进会话。
#577｜建议源码复验后关闭。Web 停启后立即更新侧栏，TUI 不受影响，普通离线和远端未知不能误判；其它页面观察到的外部启停仍以刷新为准。
#578｜建议源码复验后关闭。多位同职责成员用名字区分，回复、参与者和投递目标名称可辨认，不露出裸投递地址。
#579｜建议观察。编排约定已补，下一轮实际并行任务看独立子片是否在其它片结束前进入审查；不新增调度器。
#580｜建议源码复验后关闭。子任务可扫到状态，覆盖进行中、待汇总、完成、未答复、取消及历史关闭；不要把页内摘要当全量计数。
```

Earlier rounds (Round 199 and before) are in [`history.md`](history.md), newest first; search it, do not read it whole.

## 6. Two-machine test

`node scripts/check-machines.ts --remote orb:<vm>` or `--remote ssh:<host>` runs and judges what used to be a manual list: joining, questions and follow-ups, queueing and editing, restarts on either side, the hub down (direct link, then backfill), and a member's machine gone. For the VM on this Mac:

```bash
node scripts/check-machines.ts --remote orb:round128-native-check --node /home/cafecheck/round128-node/bin/node --member-address <this Mac's LAN address>
```

What it cannot do, for a person with two physical machines:

1. Put the member's machine to sleep during a question and wake it: it answers or fails cleanly.
2. Change networks on the hub's machine: the other one finds it again, else `cafe root set <new-ip>:4777`.
3. Reboot a machine with `cafe daemon install`: Cafe is back without help. (Installing, stopping and restarting the service is checked in CI.)

Logs under `CAFE_HOME` (`~/.cafe` by default): `daemon.log` is timestamped and capped, `daemon.log.1` holds the prior rotation, and `logs/barista-*.log` holds worker output. New service definitions send raw startup output to `daemon.stdout.log`. An existing service definition may still point at `daemon.log`.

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

- They write in Chinese; answer in Chinese. They decide quickly when given numbered questions with a recommended answer (last used number: **Q181**). On 2026-11-24 night they approved the Web small fixes (#63/#74/#64) directly and asked that the session finish every non-blocking task, report review items at the end, and hand off; do not wait on them for anything that does not need a person. On 2026-11-20 they approved #20 Q1–Q4, #27 Q1–Q5 and #28 Q1–Q4 (Discord), accepted a brief stop for upgrades, deferred read-only tokens, and required that **large attachment contents never be put into an agent's context automatically**. On 2026-11-21 they asked for **one intuitive `/cafe` entry across Claude/pi/omp** and for the inconsistent group to be renamed: the Customer command is `/cafe` everywhere; the Claude plugin's session pause/resume moved to `/cafe-barista`.
- New feature areas: go through the decisions first; small fixes go straight ahead. When they are away, follow the recommendations, keep going on what does not need them, and list the review items at the end.
- Commit when asked (or at the end of an away batch they asked to hand off), with a stat or diff shown first; messages end with the Co-Authored-By line.
- Restart their daemon yourself after daemon / web changes (section 8). Publishing to npm and changing their Claude / Codex config stay with them.
- UI prototypes are Claude artifacts: v1 https://claude.ai/artifact/JQDywMh5YuYWsT7yaMXtSK, routing-history display https://claude.ai/artifact/JJit3GCxiQZUypYVWZFxFg (approved: Q51–Q53 as recommended), older threads + search https://claude.ai/artifact/ARjRg8XRAdsx44YSdYehvZ (approved: Q67–Q68 as recommended), versions https://claude.ai/artifact/SVLEJhirFrxq7ugMipjeiZ (Q71 A, implemented), agent kinds https://claude.ai/artifact/X3F3dx2PtBQf3R5HwsiRL5 (Q81–Q83 as recommended, implemented). Artifacts are unavailable under `ANTHROPIC_AUTH_TOKEN`; the v3-3 workbench used a local prototype instead: [`docs/prototypes/web-workbench-2026-11-19.html`](../prototypes/web-workbench-2026-11-19.html) (Q101–Q107, implemented).

**Suggested skills for the next agent** (call via Skill): `superpowers:systematic-debugging` and `superpowers:test-driven-development` for anything the tester reopens; `superpowers:using-git-worktrees` before a round of changes; `superpowers:verification-before-completion` before a merge or a release; `issuemd` to read the external ledger (read-only); `cafe` for live network diagnosis; `playwright` for browser regressions; `superpowers:brainstorming` for a new feature area.
