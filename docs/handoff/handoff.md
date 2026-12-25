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

### Round 194 — 开始工作是一条正式记录

**接续入口。** 开工前用 `git log --oneline -5`、`gh run list -L 3` 和 `npm view @blrbiran/cafe version` 看当前状态。

1. 没有遗留的开发项。测试者按下面的台账建议复验；有新问题先修。
2. 用户可见的改动攒在 [`docs/releases/next.md`](../releases/next.md)。不要主动改版本号、打 tag 或提议发版。

npm 上是 0.3.0（协议 11），Round 187 到本轮的改动都不在其中。源码是协议 13、schema 15。未修改外部台账。

**本轮改了什么（[设计](../superpowers/specs/2026-12-25-cafe-order-started-design.md)，[计划](../superpowers/plans/2026-12-25-cafe-order-started.md)）。** 以前没有记录 agent 什么时候开始做，各处自己猜，于是只有 pi/omp 主动排队的需求才显示“排队中”，排队还会用掉工作时限。

- 新事件 `order.started`，由 `order/begin` 写入。pi/omp、Codex、Claude Code、`cafe serve` 都在交给模型之前登记。收到但没开始就是“排队中”，都能修改。
- 等待最多 24 小时，工作从开始算最多 6 小时，互不占用。以前排过队的需求可能刚开始就因超时失败。
- 等待期间已取消、已被取代、别人已答完的需求不会再开始。
- `cafe stats` 分开显示等待、首次答复和工作时间；带追问的会话以前首次答复算错。
- 改过的需求只算一轮（原 Q163）。

规则在 [`rules/orders.md`](rules/orders.md)。

**自行决定、待维护者审核（Q167–Q172）。**

- Q167：任何 agent 的需求还没开始时，在 `cafe ask` 里按 Ctrl-C 只停止等待，不取消需求。以前只有主动排队的才这样。要取消用 `cafe cancel`。
- Q168：群发的问题已有人答完时，还没开始的成员不再开始（改了 #332 的一条规则）。
- Q169：Claude Code 会话和 Codex 终端以“交给会话”算开始，会话实际动手可能再晚最多 120 秒。
- Q170：“已回答，用了多久”仍从提问算起，包含排队，因为这是提问者等的时间。
- Q171：同时发给几个成员的问题和通知不显示排队，仍是 2 分钟窗口。
- Q172：已连接的 agent 会话要更新到协议 13：pi 和 Claude Code 自动，omp 要重启一次。

Q158–Q162、Q164、Q165 已按建议执行，维护者在 2026-12-25 批准了本轮范围。

**验证。**

- 设计评审 9 条全部采纳（一条部分采纳）。代码评审 7 条全部修正；最重的一条是进程自我更新时会等自己的队列，永远离线，已用评审者的复现脚本确认修好。
- 真实付费模型各一轮：pi 1.7.0、omp 19.4.1、Claude Code 2.1.358、Codex 0.176.1（`--model group/smart`）。第一题进行中发第二题，显示排队，把 RED 改成 BLUE，第一题做完后自动开始，只答 BLUE，仍算一轮。这些在代码评审修正之前跑的。没有取得花费金额。本机 Codex 的默认模型当时没有响应，与 Cafe 无关。
- 没有用真模型再跑“目标进行中主动排队”，它由扩展测试覆盖。
- `check-machines.ts` 在本机和 Mac ↔ Linux 虚拟机之间各七项全部通过。
- 真浏览器走了排队、修改、自动开始、计时。
- 全量 3384 通过、4 跳过、0 失败，之后只改了一句 Web 文案并重跑了 Web 测试。类型检查、路由 74/74、Web 检查和构建、Claude Code 插件 12/12、发布冒烟都通过。
- 没有实测：两台实体机、睡眠唤醒、换网络、重启后自启动。

**需要人处理。**

- 重启已打开的 oh-my-pi 会话；用 0.3.0 或更早版本打开的 pi、Claude Code 会话也要手动重启一次。
- `~/.cafe/runtime-probe-home/` 是旧文件，已批准删除，但权限规则不允许 agent 执行，要维护者自己删。
- 真实 Discord 测试需要维护者的 bot token。
- 实体机上的三项检查（§6）。

**给台账维护者（只读，以下是建议）。**

```text
#482｜继续未决，不改代码。旧统计行约 2026-12-25 自然过期。之后在测试机上看一次 cafe stats，旧的 tester@host 行消失即可关闭。注意 cafe stats 的时间一行换了写法，现在是等待、首次答复、工作三个平均值。
#552｜建议改判据后复验，通过即关闭。新判据：pi 或 oh-my-pi 前台在目标进行中收到不紧急的新需求，会话显示“排队中”；期间问进度立即有答案；目标结束后该需求自动开始，在原会话里给出普通回复，全程不用人提醒；取消后不再执行；在网页会话里点“修改排队中的需求”，或用 cafe ask --thread <会话> --replace "<新需求>"，只执行新的内容，附件保留，会话标题变成新的，轮次仍算一轮；修改时它已经开始，网页会说明没有修改并保留你写的文字；目标进行中执行 cafe daemon restart，排队的需求仍会完成；cafe team stop 后，排队的需求立即失败并写明没有开始。新增：Codex、Claude Code 和 cafe serve 正忙时，后来的需求同样显示“排队中”，可以修改，“处理中”的计时从真正开始算起。原生需求条目、优先级和自动抢占不采纳。追问不排队，等上一问回答后再发，网页上可以先写好。
#553｜台账里已按“决定不改”关闭。建议重新打开并收窄范围，复验后关闭。新判据：后台成员用 node 等启动一个服务后停止该成员，cafe team stop 的输出列出该服务的进程号、程序名、成员和启动时间，之后 cafe doctor 和团队页仍能看到；cafe barista stop 对单独的 agent 同样如此；Cafe 不结束它，也不给结束命令；oh-my-pi 的共用后台服务不出现在列表里。临时角色和预览实例的管理不采纳。
归档文件｜expunged-closed-20261221-r198.md 和 issue-20261119.archive.md 不会找回来了。issuemd check 的 W278 警告由此而来，可以用 issuemd sync FILE --archive-lost --dry-run 预览后处理，不影响未关闭的条目。
```

Earlier rounds (Round 193 and before) are in [`history.md`](history.md), newest first; search it, do not read it whole.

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
