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
npm test                   # vitest; about 3,300 tests in two projects (in-process, then process); `npx vitest run` is the same isolated run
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

### Round 197 — 一件工作只有一个子会话，两个需求可以同时做

**接续入口。** 开工前用 `git log --oneline -5`、`gh run list -L 3` 和 `npm view @blrbiran/cafe version` 看当前状态。

1. 没有遗留的开发项。先看维护者对下面“请维护者审核”几条的意见，再处理测试者复验后的新问题。
2. 用户可见的改动攒在 [`docs/releases/next.md`](../releases/next.md)。不要主动改版本号、打 tag 或提议发版。
3. `gh run list -w audit -L 3` 看每周的依赖检查；红了就升级那个依赖。

npm 上是 0.3.0（协议 11），Round 187 到本轮的改动都不在其中。源码是协议 **14**（本轮从 13 升上来）、schema 15。未修改外部台账。

**本轮改了什么。** 台账 #554–#568 从用户角度重新设计，不逐条打补丁。维护者批准了 Q173–Q178。

- **一件工作一个子会话。** 重试、评审后修改、换人都是同一个子会话的下一轮，后来的请求也能接着用它。接手的成员看得到前面的完整历史（以前团队里会过滤掉别人的答复，Q174）。重新派活之后要重新汇报，不会因为旧汇报显示已完成。规格：[`one-child-per-requirement`](../superpowers/specs/2026-12-26-cafe-one-child-per-requirement-design.md)。
- **独立的新需求**在有空闲、有自己目录的开发成员时马上开始，否则排队；同时做的改动合并后要再测一次。
- **目录占用看终端进程是否还在。** 删掉了残留预留和 `release-tui`。规格：[`directory-in-use`](../superpowers/specs/2026-12-26-cafe-directory-in-use-design.md)。
- **状态只有一种说法。** 卡片、搜索、子任务和会话页都写明谁在处理、谁在排队；CLI 同样。
- **会话页重排。** 状态只出现一次，回答区只放真正的回答，子任务折叠、有问题时自动展开。1 轮 7 个子任务的页面在 1600×1000 下从 6,916 px 降到 1,299 px，第一条回答的位置从 1,494 px 提到 419 px。
- 查找和筛选：`cafe threads --status queued`、按完整会话或 Order 编号搜索、`cafe agents` 显示团队、未知团队名和非法参数都有下一步、左侧栏点团队或 agent 进入它的频道。

规则在 [`rules/orders.md`](rules/orders.md)、[`rules/teams.md`](rules/teams.md) 和 [`rules/clients.md`](rules/clients.md)。

**请维护者审核（已按我的建议做完）。**

- 会话页没有先给原型看就实现了。
- `cafe team status` 去掉了失败和完成的累计数；接口里的 `failedThreads`、`doneThreads` 保留，现在只有接口使用者会读到。
- 升级那一刻正在进行的转派追问可能要重发一次。

**验证。**

- 真实付费模型（pi 默认模型）：两个独立需求由两个开发成员同时完成；每个都有一次评审不通过，修改和合并都留在原来的子会话里；合并后的测试通过，两份汇报都到了。中途重启 daemon，4 个成员都回来。评审原来会新开会话，补了一句团队约定后再跑一次，第二次评审留在了原会话。没有取得花费金额。
- 独立代码评审 13 条：5 个中等问题全部修了，8 个低危问题修了 5 条。上面的付费运行在这些修正之前；修正之后又付费跑了一个需求：开发、评审通过、合并、汇报都正常，合并留在原来的子会话里。这次评审一次就通过，所以修正后没有再验证“不通过再修改”。
- 全量 3420 通过、4 跳过、0 失败。类型检查、路由 74/74、Web 检查和构建、发布冒烟（含 pi 1.12.0、oh-my-pi 19.4.1）、`check-machines.ts`（本机和 Mac ↔ Linux 虚拟机）都通过。会话页用无头 Chromium 在四种宽度下看过，数据是模拟的。
- 没有实测：真实 Discord、两台实体机、睡眠唤醒、换网络、重启后自启动。

**评审里没有处理的低危项。**

- 从 shell 用 `cafe ask --delegate --thread` 派的下一轮按“人问的”处理，不会要求前门再汇报一次；答案在子会话里。
- 没有取到启动时间的终端，如果进程号后来被别的程序用了，目录会多占一会儿，直到那个程序退出。
- 前门换了身份（丢失会话记录后重新加入）时，只写子会话编号可能找不到原来的父请求，要写明父请求编号。

**需要人处理。**

- 重启已打开的 oh-my-pi 会话；用 0.3.0 或更早版本打开的 pi、Claude Code 会话也要手动重启一次。
- 真实 Discord 测试需要维护者的 bot token。
- 实体机上的三项检查（§6）。

**给台账维护者（只读，以下是建议）。**

```text
#554｜复验后关闭。cafe threads --status queued 可用，非法值会列出有效值；cafe thread 写明“排队中，由谁自动开始”，排队的临时回复标 queued。
#555｜复验后关闭。未知团队名会被点名，并给出下一步。
#556｜决定不改，关闭。只在人为拼出成员环境、又没有 agent 祖先进程时出现；多列一个进程没有危害，Cafe 也不会去结束它。
#557｜复验后关闭。cafe agents 显示所属团队，--json 不变。
#558｜改判据后复验关闭。新判据：终端没开着时，成员从终端改为后台（同目录）、换目录或移除，team sync 直接成功；终端还开着时，报 terminal_open，写明是哪个成员、哪个进程，关掉它再 sync 就成功。release-tui、paths --stale 和预留编号已经删除，原判据的“路径 B”作废。
#559｜改判据后复验关闭。采用约定加原有机制：有空闲且有自己目录的开发成员时，独立需求立即派出，否则排队；合并后重新测试。真实付费模型已跑通两个需求并行。不做 Cafe 内置的需求条目、优先级和自动重试。
#560｜复验后关闭。历史过滤已删除，接手的成员看得到前任的答复。原判据 1 里“广播和 collect all 保持过滤”作废：频道是范围，不是保密边界。
#561｜按“决定不改”关闭。不加 owner、branch、base 字段：一件工作只有一个子会话，它的当前成员就是负责人，分支和提交写在答复里，换人后历史也在。
#562｜改判据后关闭。派单不再要求前门知道提交号：让开发成员从当前主分支开始，并报告实际起点。只读前门不加 git 命令。合并由谁做不作规定。
#563｜复验后关闭。列出的命令在非法输入时都有 next；release-tui 已删除，相应那条判据作废。
#564｜改判据后复验关闭。点团队进入该团队频道的会话列表，点 agent 进入它的频道并按它过滤，空列表会说明过滤条件。不做“团队参与者过滤”：团队有自己的频道，按频道看就是这个团队的会话。
#565｜改判据后复验关闭。重试留在原来的子会话，不再有第二个会话，所以不需要“重试关联”。cafe team status 不再显示累计失败数。运行日志路径没有加进会话页。
#566｜复验后关闭。卡片写明谁在处理、谁在排队，多个目标都列出。
#567｜复验后关闭。CLI 和网页都能用完整的会话编号或 Order 编号搜到会话，团队页的当前会话可以点击。
#568｜改判据后复验关闭。新判据：1280×800 和 1600×1000 首屏能看到状态、接手人和第一条回答；子任务只在折叠区出现一次，失败或等人时自动展开；同一状态不重复。不再有抽屉和整页两套布局。
#482、#552、#553｜台账里已关闭，没有新的建议。
```

Earlier rounds (Round 196 and before) are in [`history.md`](history.md), newest first; search it, do not read it whole.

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

- They write in Chinese; answer in Chinese. They decide quickly when given numbered questions with a recommended answer (last used number: **Q172**). On 2026-11-24 night they approved the Web small fixes (#63/#74/#64) directly and asked that the session finish every non-blocking task, report review items at the end, and hand off; do not wait on them for anything that does not need a person. On 2026-11-20 they approved #20 Q1–Q4, #27 Q1–Q5 and #28 Q1–Q4 (Discord), accepted a brief stop for upgrades, deferred read-only tokens, and required that **large attachment contents never be put into an agent's context automatically**. On 2026-11-21 they asked for **one intuitive `/cafe` entry across Claude/pi/omp** and for the inconsistent group to be renamed: the Customer command is `/cafe` everywhere; the Claude plugin's session pause/resume moved to `/cafe-barista`.
- New feature areas: go through the decisions first; small fixes go straight ahead. When they are away, follow the recommendations, keep going on what does not need them, and list the review items at the end.
- Commit when asked (or at the end of an away batch they asked to hand off), with a stat or diff shown first; messages end with the Co-Authored-By line.
- Restart their daemon yourself after daemon / web changes (section 8). Publishing to npm and changing their Claude / Codex config stay with them.
- UI prototypes are Claude artifacts: v1 https://claude.ai/artifact/JQDywMh5YuYWsT7yaMXtSK, routing-history display https://claude.ai/artifact/JJit3GCxiQZUypYVWZFxFg (approved: Q51–Q53 as recommended), older threads + search https://claude.ai/artifact/ARjRg8XRAdsx44YSdYehvZ (approved: Q67–Q68 as recommended), versions https://claude.ai/artifact/SVLEJhirFrxq7ugMipjeiZ (Q71 A, implemented), agent kinds https://claude.ai/artifact/X3F3dx2PtBQf3R5HwsiRL5 (Q81–Q83 as recommended, implemented). Artifacts are unavailable under `ANTHROPIC_AUTH_TOKEN`; the v3-3 workbench used a local prototype instead: [`docs/prototypes/web-workbench-2026-11-19.html`](../prototypes/web-workbench-2026-11-19.html) (Q101–Q107, implemented).

**Suggested skills for the next agent** (call via Skill): `superpowers:systematic-debugging` and `superpowers:test-driven-development` for anything the tester reopens; `superpowers:using-git-worktrees` before a round of changes; `superpowers:verification-before-completion` before a merge or a release; `issuemd` to read the external ledger (read-only); `cafe` for live network diagnosis; `playwright` for browser regressions; `superpowers:brainstorming` for a new feature area.
