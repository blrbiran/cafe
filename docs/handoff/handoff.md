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
separate job that is skipped when `claude` is not on the runner. The `native-service` job (Round 164)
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

### Round 184 — 台账新条目全部处理，机器名单落盘，发布后自动验证

**接续入口。** 开工前用 `git log --oneline -5`、`gh run list -L 3` 和 `npm view @blrbiran/cafe version` 看当前状态。

1. 如果 npm 上还不是 0.2.0：打开 `v0.2.0` 的 release 运行，看停在哪一步（等审批，或有失败任务）。缺少 runner 或 npm 较慢时重跑失败任务，不用新 tag。
2. npm 上已是 0.2.0：确认运行里的 `verify` 和 `announce` 通过，建议关闭 #457，然后按[计划](../superpowers/plans/2026-12-23-cafe-old-data-removal.md)删除旧数据代码。设计已评审并修订，可以直接开工。
3. 测试者抽查下面的台账建议；有新问题先修。

协议 10、schema v14 不变；未修改外部台账，未调用付费模型。

**维护者的决定（2026-12-23）。** 按新方案处理全部条目；`cafe daemon status` 在 daemon 未运行时返回 1（改掉 Round 183 对 #492 的决定）；全部通过后由 agent 推送 `v0.2.0` tag，维护者只点批准。

**#535 比台账写的严重。** 子机把中心节点的地址记成 `ws://`，下载附件时自己拼 `http://`。连 TLS 端口时失败；如果 `root` 写的是主端口，网络令牌和文件会以明文发出（用记录流量的代理证实）。现在所有发往其他机器的请求都走 `daemon.hostRequest(机器名, 路径)`，地址、加密和令牌只在这一处决定。附件改为边收边写盘，不再整个放进内存。

**#533 机器名单。** 中心节点重启后，离线的机器会从状态、doctor 和改名里消失。原因是名单只在内存里，别处各自用配置拼凑。现在中心节点把名单存进数据库的键值表，启动时读回；五处拼凑的代码删掉了。设计见 [`2026-12-23-cafe-machine-list-design.md`](../superpowers/specs/2026-12-23-cafe-machine-list-design.md)。代价：不再使用的机器会一直列为离线，直到执行 `cafe host forget`。

**#530/#531 命令行参数。** 互斥和依赖的选项改为在选项上声明，命令执行前统一检查；命令组里不再有不带错误码的报错，有测试守住。

**其余小修。** #534 空白消息由 daemon 拒绝；#536 删除没人用的接口；#537 机器地址只能用 `cafe host address` 设置，配置文件里写错会指出键名；#538 `channel list --all` 列出所有存在的频道；daemon 停止时 doctor 也提示未知配置键；`team relocate` 找不到名册时给出下一步。

**发布工作流。** 新增两步：上传后从 npm 重新下载，确认与测试过的包逐字节一致，再在全新的机器上安装并冒烟；然后用 `docs/releases/v<版本>.md` 创建 GitHub Release。手动运行仍是演练，不上传，也不建 Release。五处“0.2.0 还没发布”的说明已删除。

**评审。** 独立评审查出四处，均已修：发布后验证在没有依赖的机器上必然失败；中心节点会用从未连通的固定地址去下载；配置检查可能拒绝旧版本存下的地址，导致 daemon 起不来；下载中断留下的文件不会被清理。

**验证。** 本机全量 3290 条通过、3 条跳过；类型检查、路由评测 74/74、发布冒烟（含可选依赖，并在没有 `node_modules` 的目录里跑过发布后验证）通过。用隔离的 TLS 双机把台账的复现命令全部重跑了一遍；记录流量的代理在明文端口上没有看到任何内容。`test:release --with-optional` 的路由检查从 Round 183 起就过时了（它读日志时路由还在加载，而平时没人带这个参数），已改为看 daemon 自己报告的结果。没有实测：两台真实机器，以及从 npm 下载后的那一步（要等第一次发布）。

**第一次推 `v0.2.0` tag 失败，没有上传任何东西。** 运行 51337991449 的 `gate` 失败：按 tag 检出的仓库没有本地 `main`，压力测试和页面检查找不到基准。已修（`mergeBase` 会改用 `origin/main`）。旧 tag 指向 `fcdba4b3`，不含修复，重跑没有用；维护者同意后，tag 已移到 `87f2b5f3`，新的运行是 51346452765。在 `main` 上演练发现不了这类问题。

**tag 之后又修了四处，不在 0.2.0 里，随 0.2.1 发布。** 路由模型还在加载时，`cafe doctor` 误报“正在用规则路由”，现在两处判断合成一个 `routerCheck`； `cafe update rollback --restore` 会恢复第一次尝试留下的旧备份，丢掉两次尝试之间写入的内容，现在取旧版打得开的最新一份（`restorableBackup`）；一个读不出的 Thread 会让参与者索引每次启动都从头失败，现在跳过并记日志；发布检查的页面写入量改为与上一个发布版比较，之前只比较上一个提交，常常什么也没测。压力测试仍与上一个提交比较。

**已知但没有修。** 明文模式的中心节点使用 IPv6 `advertise` 时没有提示；要手动关掉加密才会遇到，不值得加代码。带空格的显示名不能用在 `--to agent@显示名` 里，这是既定规则：显示名随意取，地址用别名。

**需要人处理。** 批准 `v0.2.0` 的发布：打开运行 51346452765，点 Review deployments，勾选 `npm`，点 Approve and deploy。外部台账仍缺 `issue-20261119.archive.md`，需台账维护者处理。首次发布成功后，建议在 npmjs.com 的包设置里选择 “Require two-factor authentication and disallow tokens”，此后只有这个工作流能发布。

**给台账维护者（只读，以下是建议；Round 183 的建议除下列各条外仍有效，见 [`history.md`](history.md)）。**

```text
#535｜建议改为 P1，复验后关闭。除台账现象外，root 指向主端口时附件和网络令牌会以明文发送。复验：TLS 网络里从中心节点给子机的 agent 发附件，两种端口写法都应收到；明文端口上不应出现 authorization 或 /api/artifacts。
#533｜建议复验后关闭。子机离线时重启中心节点：daemon status 仍列出它，doctor 报 offline，改名成功且子机回来后生效；host forget 之后不再出现。
#530 #531｜建议复验后关闭。错误码：互斥 conflicting_options，缺少配套选项 missing_option，其他参数错误 bad_request，需要确认 confirmation_required，文件已存在 file_exists，daemon 未运行 daemon_stopped，均带 next。
#532｜建议复验后关闭（Round 183 已修，本轮逐条复跑通过）。
#534｜建议复验后关闭。空串和空白都返回 400 empty_body 和 next，notice 相同，不建 Thread。
#536｜建议改判据后关闭：GET /api/agents/stats 没有任何使用者，已删除，现在返回 404。
#537｜建议改判据后关闭：config set knownDaemons.* / pinnedDaemons.* 一律拒绝（合法地址也拒绝），改用 cafe host address，它会核对地址。手写的错误值会指出键名。
#538｜建议复验后关闭。list --all 列出所有存在的频道，含只有隐藏标记的和 agent 声明的；unhide 之后，没有对话也没有 agent 使用的频道不再列出，因为它已不存在。
#492｜建议改判据后关闭：daemon 未运行时 cafe daemon status 返回 1，JSON 仍有 running:false。
#457｜npm 上有 0.2.0 后关闭。
#482｜决定不改，约 12-25 之后复验。
```

Earlier rounds (Round 183 and before) are in [`history.md`](history.md), newest first; search it, do not read it whole.

## 6. Two-machine test (the user runs this)

A real two-machine run already happened on 2026-11-19 (Mac Root + ssh1 Docker child); it produced dogfooding #25/#29, both fixed in 0.1.3. Re-run this checklist after the fixes when convenient.

1. **Root A**: `cafe daemon start --root`; ports 4777 and 4778 reachable on the LAN/tailnet.
2. **B**: install the same version as A (from source until 0.2.0 is on npm). On A run `cafe host invite`, then run the `cafe connect` command it prints on B. Steps: [`docs/guides/network.md`](../guides/network.md).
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

- **After 0.2.0 is on npm: delete the old-data code** (the schema v1–v13 ladder, the JSONL journal import, one-time backfills). The owner decided this on 2026-12-23: 0.2.0 is the bridge release, so an older Home goes through it. Update the release gate's upgrade check at the same time. Design and plan: [`2026-12-23-cafe-old-data-removal-design.md`](../superpowers/specs/2026-12-23-cafe-old-data-removal-design.md).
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

- They write in Chinese; answer in Chinese. They decide quickly when given numbered questions with a recommended answer (last used number: **Q128**). On 2026-11-24 night they approved the Web small fixes (#63/#74/#64) directly and asked that the session finish every non-blocking task, report review items at the end, and hand off; do not wait on them for anything that does not need a person. On 2026-11-20 they approved #20 Q1–Q4, #27 Q1–Q5 and #28 Q1–Q4 (Discord), accepted a brief stop for upgrades, deferred read-only tokens, and required that **large attachment contents never be put into an agent's context automatically**. On 2026-11-21 they asked for **one intuitive `/cafe` entry across Claude/pi/omp** and for the inconsistent group to be renamed: the Customer command is `/cafe` everywhere; the Claude plugin's session pause/resume moved to `/cafe-barista`.
- New feature areas: go through the decisions first; small fixes go straight ahead. When they are away, follow the recommendations, keep going on what does not need them, and list the review items at the end.
- Commit when asked (or at the end of an away batch they asked to hand off), with a stat or diff shown first; messages end with the Co-Authored-By line.
- Restart their daemon yourself after daemon / web changes (section 8). Publishing to npm and changing their Claude / Codex config stay with them.
- UI prototypes are Claude artifacts: v1 https://claude.ai/artifact/JQDywMh5YuYWsT7yaMXtSK, routing-history display https://claude.ai/artifact/JJit3GCxiQZUypYVWZFxFg (approved: Q51–Q53 as recommended), older threads + search https://claude.ai/artifact/ARjRg8XRAdsx44YSdYehvZ (approved: Q67–Q68 as recommended), versions https://claude.ai/artifact/SVLEJhirFrxq7ugMipjeiZ (Q71 A, implemented), agent kinds https://claude.ai/artifact/X3F3dx2PtBQf3R5HwsiRL5 (Q81–Q83 as recommended, implemented). Artifacts are unavailable under `ANTHROPIC_AUTH_TOKEN`; the v3-3 workbench used a local prototype instead: [`docs/prototypes/web-workbench-2026-11-19.html`](../prototypes/web-workbench-2026-11-19.html) (Q101–Q107, implemented).

**Suggested skills for the next agent** (call via Skill): `superpowers:systematic-debugging` and `superpowers:test-driven-development` for anything the tester reopens; `superpowers:using-git-worktrees` before a round of changes; `superpowers:verification-before-completion` before a merge or a release; `issuemd` to read the external ledger (read-only); `cafe` for live network diagnosis; `playwright` for browser regressions; `superpowers:brainstorming` for a new feature area.
