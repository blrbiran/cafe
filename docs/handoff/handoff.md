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
- Daemons exchange their cafe version in `initialize`: a different `PROTOCOL_VERSION` (2 since Round 94, #319 v10 B1) is refused with `protocol_mismatch` and an upgrade hint; a different cafe version on the same protocol only warns (`cafe daemon status`, Network page). `/api/health` reports `protocolVersion`; the CLI checks it once before a write and the MCP server before each ask (this replaced the per-feature checks for `teams`/`channels`/`escalate`/`collect`/`team-sessions`; `requireFeature` stays for `caller-auth-v1`). `cafe update` refuses a release on another protocol and prints the manual upgrade steps (README, "Upgrading to protocol 2"). Published as the npm package `@blrbiran/cafe` (command `cafe`).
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
npm test                   # vitest; baseline ~1298 tests in two projects (in-process, then process); `npx vitest run` is the same isolated run
npm run routing:eval       # offline rules eval: 67 scored cases, 3 blocked team cases, no model cost
npm run check --workspace @cafe/web && npm run build:web
npm run test:claude-plugin # claude plugin validate + claude plugin test (needs Claude Code ≥ 2.1.3xx on PATH, see traps)
npm run test:release       # only when packaging/paths changed; ~1 min, no model
node packages/cli/bin/cafe.js daemon start --root     # or `npm link --workspace @cafe/cli` then `cafe ...`
open http://127.0.0.1:4777/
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

### Round 182 — 真实 OMP 冷启动、对话框上限的归因、自启任务锁、handoff 拆分

**接续入口。** 没有遗留的开发项。下一步取决于测试者复验，之后发布 0.2.0。协议 10、schema v14 不变；未发布 npm，未修改外部台账，未调用付费模型。

**#473 找到了产品缺陷。** CI 的 `native-service` 现在用真实 Pi 1.7.0 和 OMP 19.4.1，由 launchd/systemd 管理的 daemon 在空 Home 里启动只读成员，再重启一次复查。第一次运行时 Pi 通过，OMP 两个平台都失败：只读检查用的隔离目录里没有模型，OMP 没有模型就退出。本机以前能通过，是因为 OMP 自动发现了正在运行的 Ollama。成员指定自定义模型时，Pi 和 OMP 的检查也会失败。现在检查脚本自带一个不会被调用的占位模型，成员的真实启动参数不变。代价：成员的模型名写错时，检查不再提前发现，由成员启动时报错。原报障现场的超时没有再现，根因仍不能确定。

**#495。** 对话框到上限被中断的订单，拒绝原因以 `dialog_limit` 开头并写明次数。标记由扩展写在当时正在处理的订单上，不靠时间或最近订单推断。真实 Pi 和 OMP 配脚本模型各跑通一次。

**自启任务锁。** `hub-by-invite` 偶发失败的根因：自启任务按系统账号共用一把锁，两个 Home 同时启动时，后来的直接报 `service_job_busy`。现在最多等 15 秒。修复前 8 组并行 7 组失败，修复后 8 组全过。

**其他偶发失败。** `web-settings` 等到的是上一次操作的提示，`team-worker-permissions` 的等待比产品自己的时限还短，都已修。`release-route` 会把 git 检查失败说成“文件已变化”，已改为如实提示并在下次请求重查；那次失败当时的确切原因没有证据，全量测试期间监视源码目录，没有测试写入。

**文档。** 本文件从 145 KB 降到约 30 KB：§2 移到 [`code-map.md`](code-map.md)，§4 和 §8 按主题移到 [`rules/`](rules)。除四条已更新的规则外逐行保留。0.2.0 发布说明补上了最近几轮的行为变化。

**维护者的决定（2026-12-23）。** 0.2.0 等测试者复验后再发布。机器加入网络后，以前的对话在中心节点可见，保留这个默认。ssh1 无法连接，#376/#474 的现场核对做不了。

**验证。** 本地全量测试 3242 通过、3 跳过、0 失败；typecheck、`routing:eval`（74/74）、`test:release` 通过。合并前在临时分支试跑 CI（51273324018），8 个任务全绿，含 macOS 和 Ubuntu、Node 22 和 24 的 `native-service`。试跑之后又改了评审提出的三处小问题（只标记已开始的订单、拒绝符号链接的检查目录、daemon 启动时 git 失败的提示），由上面的本地测试和合并后的 `main` CI 覆盖。没有运行页面和压力检查：复制、存储和网页产品代码未改。

**需要人处理。** #376/#474：ssh1 连不上，要么接受隔离测试证据结案，要么继续开放，待维护者决定。#457：复验通过后发布 0.2.0。外部台账仍有 190 个 E134 错误，且缺少 `issue-20261119.archive.md`，需台账维护者处理。

**给台账维护者（只读，以下是建议；Round 181 的建议除下列各条外仍有效，见 [`history.md`](history.md)）。**

```text
#473｜建议可复验。真实 systemd（Ubuntu）和 launchd（macOS）管理的 daemon，在空 Home 冷启动只读 Pi 1.7.0 和 OMP 19.4.1 成员均上线，重启后再次上线；每次提交由 CI 的 native service 任务检查。另修一处缺陷：没有本地 Ollama 的机器上，只读 OMP 成员一律起不来，报 No default model selected；复验时请停掉 Ollama，或用没有 Ollama 的机器。成员指定自定义模型时的同类失败一并修复。原现场的超时没有再现，根因不作结论。
#495｜建议可复验，不再延后。对话框到上限被中断时，订单的拒绝原因以 dialog_limit 开头，写明对话框次数；普通中断、重启和断线的文案不变，worker 日志保留完整细节。
新增（已修，请按需记账）｜同一系统账号下两个 Home 同时执行 cafe daemon start，后来的一个直接失败并报 service_job_busy。现在会等待，最多 15 秒。
#376/#474｜ssh1 无法连接，不能做现场核对。等维护者决定按隔离测试结案还是继续开放。
#457｜维护者决定复验后发布 0.2.0。
```

Earlier rounds (Round 181 and before) are in [`history.md`](history.md), newest first; search it, do not read it whole.

## 6. Two-machine test (the user runs this)

A real two-machine run already happened on 2026-11-19 (Mac Root + ssh1 Docker child); it produced dogfooding #25/#29, both fixed in 0.1.3. Re-run this checklist after the fixes when convenient.

1. **Root A**: `cafe daemon start --root`; `cafe config get token`; port 4777 reachable on the LAN/tailnet.
2. **B**: `npm i -g @blrbiran/cafe` (same version as A; or clone + `npm install && npm run build:web`); `cafe config set token <A's token>`; then either `cafe root set <A-ip>:4777` or, on the same LAN, just `cafe daemon start` and check `cafe root discover` / the log line `discovered root`.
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

- Multi-level Daemon hierarchy (codex `parent`/AgentPath idea) — not started; only two levels exist.
- **Attachments (#20)**: phases 1 and 2 are implemented (Order and Barista reply attachments, cross-host pull/proxy). Remaining: `cafe reply` for arbitrary external processes, a Bridge/serve file producer, a pull-later queue for offline Customers, upload progress, orphan staging cleanup. Spec is `docs/specs/v4-1-attachments.md`.
- LLM routing: rules are 67/67 offline and the LLM has policy/stability/caching (`docs/specs/v4-4-routing-accuracy.md`). The current real-model baseline is `docs/eval/routing-2026-11-24.json` — **134/134 = 100%** in the committed run (a second run of the same model: 133/134), p50 ~3.7–3.8 s, 0 fallbacks, and 1–3 unstable no-owner cases (`what is the meaning of life`, `帮我随便看看`, `hello`) — taken after the #39 per-target variants landed. (`routing-2026-11-21.json`, 124/126, is historical.) `confidence`/`whyNot`/fanout are still not exposed in the UI.
- Full event store and web virtualization (dogfooding #31/#33/#34) — tail-read Thread paging, bounded metadata, snapshot summaries, Thread pagination, an **FTS5 trigram search index**, **LRU-bounded `metas`/`knownOrders`**, incremental registry saves and store batched deletes are in. Still open, **measured and deliberately not done (2026-12-21)**: Web list virtualization and snapshot paging. At 20,000 Threads (`scripts/perf-read.ts`: snapshot of 200 rows p50 ~40 ms at both 2k and 20k; headless Chromium on the real web build): first screen 0.87 s, 3,206 DOM nodes, no long task; after 40 "Load older conversations" pages (~2,200 Threads on screen, 34,206 nodes) one 54 ms long task and smooth scrolling. Do it when a real Home shows a long task over ~100 ms or a person reports lag. Also open: a `cafe prune` dry-run that does not stat every stale file, and **`appendEvent` is still a synchronous `appendFileSync`** on the hot path (making it async risks losing events on a crash; it is a deliberate perf item, not a bug). Baseline: `npm run perf:store`.
- pi/omp `/cafe` slash commands are in (#11); `cafe commands` installs the Claude `/cafe-ask` file; `$cafe` stays for Codex. Config diff/apply, pending config, the stale-web-build banner and Web doctor are in (#21/#18).
- **Update/rollback (#27)**: the daemon updates itself in place and a child follows its hub by itself (Round 172, `docs/superpowers/specs/2026-12-21-cafe-in-place-handover-design.md`; the original `docs/specs/v4-2-update-rollback.md` is history). Not done: canary/staged roll-out, Windows, `cafe daemon restart` through `execve`. **Connector SDK (#28)** is implemented through the **Discord** platform (`docs/specs/v4-3-connector-sdk.md`): `cafe connector install|list|status|start|stop|restart|logs|config|remove`, the `@cafe/connector` SDK (thread map / seen events / outbox, atomic writes, stdout heartbeat protocol), a mock connector, a **Discord connector** (`discord-core.ts` core + `discordjs.ts` adapter; allowlists, `requireMention`, `allowDMs`, @everyone rejection, 2000-char chunking, idempotent event → Order → SSE follow), the optional `POST /api/orders` `idempotencyKey`, a **crash-restart supervisor** (`cafe connector supervise`, backoff + crash-loop give-up), and the SDK **packaged in the release** (`connector/`). Still open: a **real Discord end-to-end run** (needs the user's bot token + the Message Content intent), attachment support, and nonce/`enforce_nonce` outbound dedup for Discord.
- Phase 2 follow-ups: the web UI could show "paused" for a Claude session (`/cafe off` currently just leaves the network); a Codex `--tui` Barista could prefer the shared app-server daemon's live events when the TUI uses it (today it always polls `thread/turns/list`, ~1 s).
- CI exists (`.github/workflows/ci.yml`): verify on Node 22.23/24, native-service on macOS/Ubuntu × Node 22.19/24, hub-follow, claude-plugin. verify also runs `routing:eval` on the keyword rules only; the paid model run stays local.
- LAN security: **TLS is implemented and hardened** (v4-6 #61, see §1/§5): CA + leaf, dual port, fail-closed, TOFU CA fingerprint, **per-peer Host ID + key binding enforced on Daemon links (the separate leaf TOFU pin was dead code and was removed in #319 v10 B2)**, **leaf renewal (start + every 5 min while running, #91)**, **exact SAN coverage**. Remaining is phase 2: mutual TLS (a client certificate per peer) and ECDSA leaves (`node-forge` 1.x has no EC keygen); the token still travels inside TLS rather than replacing it.
- `search` uses the FTS5 trigram index (`search_index`) for 3+ char queries and falls back to the JSONL scan below that; `threadsNeedingIndex()` + `backfillSearchIndex()` index Threads that predate the index. A short/symbol-only query returns [] from the index path rather than erroring.
- Web: maybe a routing-quality view (eval numbers are only in `tests/routing-eval.test.ts` and `cafe stats`).

## 8. Traps already found

They are in the subject files listed in §4. Shell, test and tooling traps are in [`rules/testing.md`](rules/testing.md); read that one before you run anything.

## 9. Working with this user

- They write in Chinese; answer in Chinese. They decide quickly when given numbered questions with a recommended answer (last used number: **Q128**). On 2026-11-24 night they approved the Web small fixes (#63/#74/#64) directly and asked that the session finish every non-blocking task, report review items at the end, and hand off; do not wait on them for anything that does not need a person. On 2026-11-20 they approved #20 Q1–Q4, #27 Q1–Q5 and #28 Q1–Q4 (Discord), accepted a brief stop for upgrades, deferred read-only tokens, and required that **large attachment contents never be put into an agent's context automatically**. On 2026-11-21 they asked for **one intuitive `/cafe` entry across Claude/pi/omp** and for the inconsistent group to be renamed: the Customer command is `/cafe` everywhere; the Claude plugin's session pause/resume moved to `/cafe-barista`.
- New feature areas: go through the decisions first; small fixes go straight ahead. When they are away, follow the recommendations, keep going on what does not need them, and list the review items at the end.
- Commit when asked (or at the end of an away batch they asked to hand off), with a stat or diff shown first; messages end with the Co-Authored-By line.
- Restart their daemon yourself after daemon / web changes (section 8). Publishing to npm and changing their Claude / Codex config stay with them.
- UI prototypes are Claude artifacts: v1 https://claude.ai/artifact/JQDywMh5YuYWsT7yaMXtSK, routing-history display https://claude.ai/artifact/JJit3GCxiQZUypYVWZFxFg (approved: Q51–Q53 as recommended), older threads + search https://claude.ai/artifact/ARjRg8XRAdsx44YSdYehvZ (approved: Q67–Q68 as recommended), versions https://claude.ai/artifact/SVLEJhirFrxq7ugMipjeiZ (Q71 A, implemented), agent kinds https://claude.ai/artifact/X3F3dx2PtBQf3R5HwsiRL5 (Q81–Q83 as recommended, implemented). Artifacts are unavailable under `ANTHROPIC_AUTH_TOKEN`; the v3-3 workbench used a local prototype instead: [`docs/prototypes/web-workbench-2026-11-19.html`](../prototypes/web-workbench-2026-11-19.html) (Q101–Q107, implemented).

**Suggested skills for the next agent** (call via Skill): TLS (#61) and per-target questions (#39) are implemented; use `superpowers:brainstorming` for #71 team/channel design and TLS phase 2, `superpowers:writing-plans` once a spec is approved, and `superpowers:systematic-debugging` plus `superpowers:test-driven-development` for the regressions listed in §5. Use `cafe` for live network diagnosis and `playwright` for browser regressions. For UI design, use `artifact-design` when the artifact tool is available. A local HTML prototype works when it is unavailable.
