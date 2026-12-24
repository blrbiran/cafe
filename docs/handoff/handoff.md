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

### Round 191 — 遗留程序变成随时可查的状态，停止误列运行时的共用服务

**接续入口。** 开工前用 `git log --oneline -5`、`gh run list -L 3` 和 `npm view @blrbiran/cafe version` 看当前状态。

1. Round 192 由另一个 session 在 `round-192` 分支上做：daemon 重启后保留排队中的 Order、pi/omp 成员的会话和已交出的工作，Ctrl-C 对排队的 Order 只停止等待，CI 里给 npm 加重试。先看它是否已合并，不要重复做。
2. 测试者按下面的台账建议复验；有新问题先修。
3. 用户可见的改动攒在 [`docs/releases/next.md`](../releases/next.md)。不要主动改版本号、打 tag 或提议发版。

npm 上是 0.3.0，Round 187 到本轮的改动都不在其中。协议 12、schema 15，本轮未变。未修改外部台账。

**本轮改了什么（[设计](../superpowers/specs/2026-12-25-cafe-leftover-programs-as-state-design.md)）。**

- Round 190 的遗留列表会把 oh-my-pi 所有会话共用的后台服务列出来，还给出 `kill` 命令。照做会影响用户别的会话。现在运行时自己的程序及其子进程都不列，也不再给结束命令（#553）。
- 遗留程序从“停止团队时的一次提示”改为一份随时可查的状态，规则只有 `proc/leftover.ts` 一处。`team stop`、`team sync`、`team remove`、`team relocate`、`barista stop`、`cafe doctor` 和团队页都读它；单独运行的后台 agent 也算在内。
- 会话占用时的报错和指南写明用 `--replace` 修改排队中的需求（#552）。

规则在 [`rules/teams.md`](rules/teams.md) 和 [`rules/orders.md`](rules/orders.md)。

**自行决定、待维护者审核（Q148–Q150）。**

- Q148：运行时按程序名和祖先排除。代价是成员特意放到后台的另一个 `claude` 或 `codex` 也不列。
- Q149：遗留程序做成状态，不在每个停止入口各做一次提示。升级前启动的程序没有目录信息，只在 `cafe doctor` 里列出。
- Q150：维持“只列出、不结束”（Q146）和“用成员自己的队列”（Q145），去掉 `kill` 提示；原生需求条目、优先级和自动抢占仍不做。Q145 里“要改就取消重发”作废，用 `--replace`。
- Round 189、190 的自行决定仍待审核，见 [`history.md`](history.md)。

**验证。**

- 设计评审 12 条必改和建议全部采纳；代码评审 5 条，修 4 条，1 条写成已知限制。最重要的一条：目录从 `ps` 文本里截取时，会带出后面 bash 导出函数的内容，并让停止命令漏报。已修并有测试。
- 真实进程测试：团队和单独 agent、停止、同步、移除、doctor、上一代程序、含中文和 ` b=c` 的目录、无 locale。在维护者的 Home 上只读检查过，共用服务不再列出。
- 两个 daemon 之间的排队（子节点到子节点）已由测试覆盖，等待时间可以超过工作本身的上限。
- 全量 3331 通过、4 跳过、1 条偶发失败（`clarification-direct` 在高负载下 `ECONNRESET`，单独重跑通过，已记入 `tests/.flaky.jsonl`）。类型检查、路由 74/74、Web 检查和构建、Claude Code 插件 12/12、发布冒烟都通过。
- 真浏览器加隔离的 Home：成员运行时团队页不列它的服务，点停止后立即列出进程号、程序名、成员和启动时间。
- 没有实测：两台真实机器、真实等待 24 小时。本轮没有付费模型运行。

**已知看不到的程序。** macOS 的系统自带程序（如 shell 循环）和改了进程标题的程序；Alpine 的 `ps` 总是“没能检查”。详见设计第 6 节。

**需要人处理。**

- 用 0.3.0 或更早版本打开的 pi、oh-my-pi、Claude Code 会话要手动重启一次。oh-my-pi 不能自己重新加载扩展，协议升级后都要重启。
- 外部台账缺 `expunged-closed-20261221-r198.md` 和 `issue-20261119.archive.md`，只能由测试者提供。
- 真实 Discord 测试需要维护者的 bot token。
- 两台真实机器上的排队测试（§6）。

**给台账维护者（只读，以下是建议）。**

```text
#482｜继续未决，不改代码。旧统计行约 2026-12-25 自然过期。之后在测试机上看一次 cafe stats，旧的 tester@host 行消失即可关闭。
#552｜建议改判据后复验。新判据：pi 或 oh-my-pi 前台在目标进行中收到不紧急的新需求，会话显示“排队中”；期间问进度立即有答案；目标结束后该需求自动开始，在原会话里给出普通回复，全程不用人提醒；取消排队中的需求后它不再执行；用 cafe ask --thread <会话> --replace "<新需求>" 可以修改排队中的需求，只执行新的。原生需求条目、优先级和自动抢占不采纳。
#553｜建议重新打开并收窄范围，复验后关闭。新判据：后台成员用 node 等启动一个服务后停止该成员，cafe team stop 的输出列出该服务的进程号、程序名、成员和启动时间，之后 cafe doctor 和团队页仍能看到；cafe barista stop 对单独的 agent 同样如此；Cafe 不结束它，也不给结束命令；oh-my-pi 的共用后台服务不出现在列表里。临时角色和预览实例的管理不采纳。
归档文件｜请把 expunged-closed-20261221-r198.md 和 issue-20261119.archive.md 放回台账所在目录；台账里有指向它们的记录，目前打不开。
```

Earlier rounds (Round 190 and before) are in [`history.md`](history.md), newest first; search it, do not read it whole.

## 6. Two-machine test (the user runs this)

A real two-machine run already happened on 2026-11-19 (Mac Root + ssh1 Docker child); it produced dogfooding #25/#29, both fixed in 0.1.3. Re-run this checklist after the fixes when convenient.

1. **Root A**: `cafe daemon start --root`; ports 4777 and 4778 reachable on the LAN/tailnet.
2. **B**: install the same version as A. On A run `cafe host invite`, then run the `cafe connect` command it prints on B. Steps: [`docs/guides/network.md`](../guides/network.md).
3. On B start a Barista in a dir with `.cafe`: `cafe barista start --dir <dir>`, with `--agent omp|codex|claude` for another runtime.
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

- They write in Chinese; answer in Chinese. They decide quickly when given numbered questions with a recommended answer (last used number: **Q150**). On 2026-11-24 night they approved the Web small fixes (#63/#74/#64) directly and asked that the session finish every non-blocking task, report review items at the end, and hand off; do not wait on them for anything that does not need a person. On 2026-11-20 they approved #20 Q1–Q4, #27 Q1–Q5 and #28 Q1–Q4 (Discord), accepted a brief stop for upgrades, deferred read-only tokens, and required that **large attachment contents never be put into an agent's context automatically**. On 2026-11-21 they asked for **one intuitive `/cafe` entry across Claude/pi/omp** and for the inconsistent group to be renamed: the Customer command is `/cafe` everywhere; the Claude plugin's session pause/resume moved to `/cafe-barista`.
- New feature areas: go through the decisions first; small fixes go straight ahead. When they are away, follow the recommendations, keep going on what does not need them, and list the review items at the end.
- Commit when asked (or at the end of an away batch they asked to hand off), with a stat or diff shown first; messages end with the Co-Authored-By line.
- Restart their daemon yourself after daemon / web changes (section 8). Publishing to npm and changing their Claude / Codex config stay with them.
- UI prototypes are Claude artifacts: v1 https://claude.ai/artifact/JQDywMh5YuYWsT7yaMXtSK, routing-history display https://claude.ai/artifact/JJit3GCxiQZUypYVWZFxFg (approved: Q51–Q53 as recommended), older threads + search https://claude.ai/artifact/ARjRg8XRAdsx44YSdYehvZ (approved: Q67–Q68 as recommended), versions https://claude.ai/artifact/SVLEJhirFrxq7ugMipjeiZ (Q71 A, implemented), agent kinds https://claude.ai/artifact/X3F3dx2PtBQf3R5HwsiRL5 (Q81–Q83 as recommended, implemented). Artifacts are unavailable under `ANTHROPIC_AUTH_TOKEN`; the v3-3 workbench used a local prototype instead: [`docs/prototypes/web-workbench-2026-11-19.html`](../prototypes/web-workbench-2026-11-19.html) (Q101–Q107, implemented).

**Suggested skills for the next agent** (call via Skill): `superpowers:systematic-debugging` and `superpowers:test-driven-development` for anything the tester reopens; `superpowers:using-git-worktrees` before a round of changes; `superpowers:verification-before-completion` before a merge or a release; `issuemd` to read the external ledger (read-only); `cafe` for live network diagnosis; `playwright` for browser regressions; `superpowers:brainstorming` for a new feature area.
