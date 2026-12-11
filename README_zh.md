# cafe

[English](README.md) | [中文](README_zh.md)

cafe 是一个 agent 网络：任意一方发出的一条消息（Order），会被路由到网络上最适合回答它的一个或一组 agent（Barista）。术语见 [GLOSSARY.md](./GLOSSARY.md)，关键架构决策见 [docs/adr/](./docs/adr/)。

```
                ┌──────────── Root Daemon (host A) ────────────┐
                │  权威 Registry · 中转所有 Order · 全网 web UI │
                └───────▲──────────────────────────▲───────────┘
                        │ ws (token)               │ ws (token)
            ┌───────────┴──────────┐   ┌───────────┴──────────┐
            │ Daemon (host B)      │   │ Daemon (host C)      │
            │ Registry 副本 · 路由  │   │ Registry 副本 · 路由  │
            └──▲──────▲───────▲────┘   └──▲──────────▲────────┘
               │      │       │           │          │
          pi (TUI)  pi (rpc)  cafe CLI   Codex /    Claude Code / Codex
          Barista   Barista   Customer   Claude     （通过 cafe mcp 或 skill
                                         Barista     当 Customer）
```

- 每个 Host 一个 **Daemon**，监听单一端口（默认 4777），在该端口上提供 HTTP API、`/ws` WebSocket 与 web UI。
- 发起方所在的 Daemon 负责做 **Routing Decision**：配置了 `router.model` 时用 LLM（通过 pi SDK）决策，否则按关键词规则。Order 原文透传，不做改写。
- Root 在线时，所有 Order 都经 Root 中转（ADR-0001）。Root 离线时，同一 Host 内的 Order 照常投递，跨 Host 的 Order 直连目标 Daemon（ADR-0004）；连不上才返回 `root_unreachable`。Root 恢复后，离线期间的会话会补发给它。
- Registry 由 Root 复制到每个 Daemon（ADR-0002）。Thread 内容存放在 `~/.cafe/sessions/<date>/<threadId>.jsonl`，SQLite 里只存元数据（ADR-0003）。

## Quick start

需要 Node ≥ 22.19。

```bash
npm i -g @blrbiran/cafe
cafe init --yes --name my-agent --description "what this agent can answer"
cafe daemon start --root
cafe doctor                       # 检查并打印下一步；全部正常时输出 all checks passed，否则给出 warning/failure 条数
open http://127.0.0.1:4777/       # web UI
```

`cafe --help` 里有同一份 quick start。多台机器请装同一个版本：协议不兼容的版本会被拒绝连接，版本不同但兼容时 `cafe daemon status` 和网络页会提示。

初次安装后，如果只在本机使用 agent，运行 `cafe daemon start` 即可，不需要 `--root`。没有配置过或连接过中心节点时，Web UI 显示「实时更新中 · 仅本机」。默认仍会在局域网上查找中心节点，但不会把本机自动设为中心节点。「连不上中心节点」表示这台机器有要连接的中心节点，只是当前未连上。`cafe init` 设置的是当前目录下的 agent 身份，不会改变本机在网络中的角色。

## 身份：`.cafe`

`.cafe` 是一个 YAML 文件，给在这个目录里启动的 agent 提供名字、描述和角色。`cafe init` 会写一个带注释的最小文件：

```yaml
name: billing
description: "Owns the billing service: invoices, VAT, payment provider integration."
tags: [billing, invoice, vat]
scope: [~/code/billing]
role: barista        # or customer（只提问，不接 Order）
concurrency: 1       # headless worker 进程数
```

- 没有 `.cafe` 时：Customer（CLI、MCP、Claude Code / Codex）以目录名匿名工作；Barista（`serve`、`barista start`）需要显式身份，会提示 `cafe init`。
- 目录名也叫 `.cafe` 的是 cafe 的数据目录（`~/.cafe`），不会被当成身份文件；`cafe init` 也不会覆盖它。
- `.cafe` 解析失败时会指出文件路径、缺失字段和最小模板，而不是裸 `EISDIR` / ZodError。
- Git 仓库里的 team `.cafe` 是运行时名册，内容会独立于分支合并变化。`cafe init` 会提示忽略它；运行 `cafe init --gitignore` 才会写入忽略规则。若名册仍被 Git 跟踪，`cafe team start` 和 `sync` 会警告。已有跟踪文件时，添加忽略规则后运行 `git rm --cached .cafe`，停止合并旧副本；工作区文件会保留。

改名和别名（不影响路由键和历史；见 [ADR-0007](docs/adr/0007-display-names-and-aliases.md)）：

```bash
cafe host rename mac-mini-2         # 本机 Host 的展示名（热更新）
cafe host alias old-mac-mini        # 用户别名：优先展示，可删除
cafe host unalias old-mac-mini      # 删除用户别名（自动保留的旧名字仍可路由）
cafe agent rename billing@mac-mini billing-owner   # Agent 展示名，Address 不变
cafe agent alias billing@mac-mini invoices         # 用户别名（alias-first 展示）
cafe agent unalias billing@mac-mini invoices
cafe daemon rename ssh1 ssh1-docker # Root 上改另一台 Daemon 的展示名
cafe host address ssh1 30.251.57.17:4777   # 仅 Root：固定其他机器访问这台机器用的地址
cafe host address ssh1 --clear             # 清除固定的地址
cafe host forget ssh9                      # 仅 Root：移除一台离线机器和它的 Agent（Network 页「移除」）
```

内部 `host`、`agentId` 和 Address 不变，旧 Thread/统计继续有效。改名不再把旧名字放进展示候选：旧名进入 `legacyAliases` 只用于路由；`aliases` 是用户显式添加的别名，展示优先级是 `alias → displayName → 稳定名`。Web 会把两类都显示为 chip，只有用户别名有删除按钮。

## 作为 Customer

- **Claude Code / Codex（推荐 MCP）**：`cafe mcp install` 用户级注册 `cafe mcp`（`--dry-run` 只打印命令，`--client claude|codex` 只装一个）。工具：`cafe_agents`、`cafe_ask`、`cafe_wait`、`cafe_cancel`。注册的是绝对 node + cafe.js 路径；换了 Node 版本或移动仓库后要重装。
- **skill**：`cafe skill install` 创建软链 `~/.claude/skills/cafe` 和 `~/.agents/skills/cafe`。Codex 用 `$cafe` 引用，pi 用 `/skill:cafe`。

各宿主的 cafe 入口（都可以再用 CLI 或 MCP 提问）：

| 宿主 | 自然入口 | 说明 |
|---|---|---|
| Codex | `$cafe` + MCP 工具 | `cafe mcp install` 让 Codex 成为 **Customer**；`cafe barista start --agent codex` 才让它成为 **Barista** |
| pi / omp | `/cafe agents\|ask\|status\|thread\|help` + `/skill:cafe` + 扩展工具 | 扩展注册 `/cafe`，skill 仍走自己的 `/skill:cafe` 命名空间 |
| Claude Code | `/cafe agents\|ask\|status\|thread\|help`（Customer，需 `cafe commands install --agent claude`）、`/cafe-barista off\|on`（插件会话控制）、skill、MCP | Claude 插件占用 `/cafe-barista`；`/cafe` 与 pi/omp 是同一套 Customer 入口 |

`cafe mcp install` 只让宿主**提问**。要让它**回答**，启动 Barista：`cafe barista start --dir <dir> --agent codex|claude`，或 `cafe serve --preset codex|claude`（默认只读，`--write` 才放开写入）。
- **CLI**：`cafe ask "..."`、`cafe ask --to billing "..."`、`cafe ask --thread <id> "追问"`、`cafe inbox`、`cafe thread <id>`、`cafe tail`（全网 routed / delivered / acked / replied / closed 事件；`--json` 输出 JSONL，`--host` / `--type` / `--thread` 过滤，默认隐藏心跳）。
- **Web**：打开 `http://127.0.0.1:4777/`。导航固定、内容独立滚动；点对话从右侧打开，列表位置不变；导航里的 Agents 可展开看已注册 agent；设置里改显示名/别名、路由模型和后台 Barista；实况页是全网事件流。
- **从另一台设备打开 Web**（同一网络里的笔记本或手机）：用**加密地址** `https://<这台机器的地址>:4778/`（TLS 端口提供同一套 Web；`cafe daemon status` 的 `web:` 行会打印它，Web 设置 →「加密访问」列出所有地址）。第一次打开前，让那台设备信任 cafe 的证书：在设置里点「下载 cafe 证书」（或 `http://<地址>:4777/ca.crt`），装成受信任的根证书（macOS、iOS、Windows、Android、Firefox 的步骤都在那个面板里），并**在 cafe 那台机器的终端里用 `cafe root show` 核对指纹**，不要只看下载它的那个页面。信任它之后，持有 cafe CA 私钥的人可以冒充任何 https 网站给这台设备；不再用 cafe 时把它删掉。页面会要一次 token——粘贴 `cafe config get token` 的输出——之后保存在那个浏览器里（设置 →「在此浏览器忘记 token」）；链接 `…/#token=<token>` 可以免输入（`#` 后面的部分不会发到服务器，页面打开后会从地址栏去掉）。token 只放在 `Authorization: Bearer` 请求头里。明文的 `http://<地址>:4777/` 仍然能用，但会显示「未加密」提示，并给出一个带上 token 跳到加密地址的链接。还没加入网络的机器不提供证书（它在用临时证书）。见 [`docs/specs/v4-9-lan-https.md`](docs/specs/v4-9-lan-https.md)。

## 作为 Barista

### pi / omp（持久安装）

```bash
cafe extension install --agent all          # pi 写入 ~/.pi/agent/settings.json，omp 走 omp install
cafe extension status                       # 检查两边是否真的加载
cafe extension install --agent pi --dry-run # 只显示会写什么
```

`pi -e "$(cafe pi-extension-path)"` / `omp -e ...` 仍然可用，但只对本次启动有效，适合临时调试。

headless Barista（由 Daemon 托管，崩溃自动重启）：

```bash
cafe barista start --dir ~/code/billing            # pi
cafe barista start --dir ~/code/billing --agent omp
```

`barista start` 会等到 Barista 注册成功并打印它的地址。如果它一启动就失败（找不到可执行文件、`--tui` 时目录里没有 Codex 会话、`.cafe` 写错等），命令会直接报错，带上 worker 自己的报错和日志路径，不留下任何在跑的东西。连续三次刚启动就失败的 worker 会停止重试，`cafe barista list` 显示为 `failed` 并给出原因；再跑一次 `barista start` 会替换它。

### Codex / Claude Code（原生会话，由 Daemon 托管）

```bash
cafe barista start --dir ~/code/billing --agent codex    # codex app-server
cafe barista start --dir ~/code/billing --agent claude   # claude -p，每题一个进程
```

默认**只读**（Codex 只读沙箱，拒绝一切审批；Claude 只有 Read / Grep / Glob）。`--write` 只允许改 `--dir` 里的文件，不会更多；`--model <m>` 指定模型。Claude 用本机 `claude` 的登录，只读用户级设置；设了 `ANTHROPIC_API_KEY` 就改用 `--bare`。设计见 [ADR-0005](docs/adr/0005-native-codex-claude-baristas.md)。

### 正在用的终端会话

```bash
cafe claude install            # 装 cafe 的 Claude Code 插件（--dry-run 先看）
                               # 之后在有 .cafe 的目录里开的 Claude Code 会话自动接问题
                               # 会话里：/cafe 看地址，/cafe-barista off 暂停，on 恢复
                               # （旧插件的暂停/恢复占用 /cafe；重跑 `cafe claude install` 即可切换）
cafe barista start --dir ~/code/billing --agent codex --tui   # 接入该目录里的 Codex 会话
                                                             # （只有一个是直接用它并报出 id；多个要 --thread <id>）
```

问题在会话空闲时作为新的一轮进入，审批照常在终端里由你处理。同一目录里有多个 Codex 会话时，cafe 不会替你猜——命令会列出它们并让你用 `--thread <id>` 选，因为“最新的那个”往往正是你正在打字的会话。120 秒内没开始（忙、按 Esc 打断后还没发新消息、或已关闭）就以“暂时不可用”婉拒。设计见 [ADR-0006](docs/adr/0006-tui-sessions-as-baristas.md)。

### 任意命令

```bash
cafe serve --exec "<任意命令>" --dir ~/code/billing    # 或 --preset claude|codex
```

每个问题跑一次命令，prompt 走 stdin，stdout 即回答；输出 `CAFE_DECLINE: 原因` 表示婉拒。追问没有会话，只靠 prompt 里的历史。

## 团队与 channel（v4-11；v4-13 起只有一个前台）

一份 `.cafe` 可以声明一个 team。**必须有且只有一个 orchestrator**：它是团队
唯一的前台。每个成员是一个独立进程，有自己的职责、目录和 channel；
`cafe team start` 只补齐缺的 headless 成员，不碰你自己开的会话。cafe 不创建
worktree、不碰分支合入——把成员指向你准备好的目录即可。

```yaml
name: myproj
description: 这个仓库是做什么的
team:
  channel: myproj-dev        # 可省：默认由 team 名生成
  members:
    - { name: orch,  duty: orchestrator, mode: headless, dir: . }
    - { name: arch,  duty: architect,    mode: tui,      dir: ../myproj-arch }
    - { name: dev1,  duty: developer,    mode: headless, dir: ../myproj-dev1 }
    - { name: t1,    duty: tester,       mode: headless, dir: ../myproj-t1 }
    - { name: watch, duty: monitor, observer: true, channels: [myproj-dev, default], mode: tui }
```

```bash
cafe team start            # 补齐缺的 headless 成员（默认是 headless pi）
cafe team start dev1       # 只补一个（仍然发布完整名册）
cafe team sync --dry-run   # 预览哪些托管成员会启动、重启或停止
cafe team sync             # 应用 .cafe，按名册启动、重启或停止托管成员
cafe team status           # 查看本地名册、在线成员、当前 Thread 和版本
cafe team status <team>    # 在任意目录按名称查已发布的团队
cafe team status --all     # 列出已发布的团队，包括没有成员在线的团队
cafe team context <成员>   # 打印成员注册时收到的 playbook
cafe team stop             # 停掉被托管的成员；你的 TUI 会话不受影响
cafe team remove <team>    # 停掉托管成员并删除名册；请先关闭仍打开的团队终端
```

`cafe team sync` 会在本机应用名册：符合条件的新成员或重新加入的 headless 成员会启动，之前由人用 `team stop` 停掉的成员保持停止。应用前用 `--dry-run` 查看变化；预览不改运行中的名册或进程。重启 Daemon 会恢复上次已应用的名册。

Git 仓库中的 team `.cafe` 是运行时名册。把它加入 `.gitignore`，避免合并分支时恢复旧名册；`cafe init` 会提示命令，文件仍被跟踪时 `team start/sync` 也会警告。

未显式传 `--dir/--team-dir` 时，`team status/start/sync` 会从当前目录向上找最近的可读 team 名册，并报告跳过的坏副本及行列号；显式目录仍严格使用指定路径。`cafe doctor` 会提示它回退到的父目录名册。

TUI 成员用 `CAFE_TEAM_MEMBER=<名字> CAFE_TEAM_DIR=<名册目录>` 启动会话来注册；
pi/omp 里 `/cafe-team <名字>` 会列出名册并把选择记到下个会话（TUI 无法隔离
context，所以重启会话才真正生效）。Codex TUI 用 `cafe barista run --agent codex
--tui --dir <目录> --member <名字> --team-dir <目录>`。
TUI 成员的权限由终端管理。Cafe 会忽略旧名册中的 TUI `access` 设置，
并在 `cafe doctor` 和 `cafe team sync` 中指出哪些成员可以移除该字段。
扩展加载时会自检 cafe 工具能否在当前运行时（pi/omp）接收自己的参数；不能时
`cafe team status` 会在该成员后标出 "cafe tools unusable on this runtime"，`cafe doctor`
给出 `tools` 警告和下一步，不会把它显示成正常空闲的成员。
托管的 headless 成员仍按配置限制权限。Pi/OMP 的只读启动须先通过隔离验证。

**headless 成员能做什么（v4-24）。** 没写 `access:` 时，目录独占的干活成员
（上例的 dev1、t1）**可以运行命令、修改文件**：pi/omp 以你的身份带完整工具启动
（不限于 `dir`），codex/claude 用 `workspace-write` 沙箱（限于 `dir`）。前台和
observer 默认只读；目录与其他成员（终端、写权限成员或另一个干活成员）相同或嵌在
其中的干活成员也默认只读——给它一个自己的目录即可，例如一个 git worktree。只读
的 pi/omp 没有 shell（只有 read、grep、find、ls 和 cafe 工具），它的 playbook
会如实说明，不会要求它跑测试。显式的 `access: read-only` / `access: write` 总是
优先。`cafe team start/sync` 会列出谁拿到了哪种默认值，`cafe team status` 逐个成员显示。

**channel 是消息范围，不是权限边界。** Feed 顶部有 channel 切换，composer 会
显示 `→ #channel`；`cafe ask --channel <名字>` 可以发到别处。成员自己发起的新
问题默认落在它的 home channel（它列出的第一个）。

**团队只有一个前台。** `to: <team>` 只发给 orchestrator，不再组播；在 team
channel 里不带 `to:` 的新消息也一样。`to: <成员>` 指派一个人，`to: <duty>`
找该职责唯一的在线成员（多人时 `ambiguous_duty` 并列出名字）。要叫醒全队必须
显式 `broadcast: true`。追问只发给上一轮最终回复的人（没有则发给上一轮的
targets）；都不在线时报 `responders_offline`，不再退回 rules/LLM 路由。

成员注册时会在返回值里收到一份 **team playbook**（自己的职责、名册、怎么派单/
汇报/追问）。`.cafe` 名册变化时，在线成员会收到一条简短的 `team/roster` 注记
——不是 Order，也不会触发一个 turn。`cafe team stop` 只停 worker，名册保留。

- `escalate`：Barista 可以就“正在处理的那张单”向它的上级追问。这会创建同一
  channel 下、带 `parentThreadId` 的子 Thread，绝不退回路由或隐式广播。
  `cafe ask --escalate --parent <orderId> --parent-thread <threadId>`。
- `collect: all`：`cafe ask --collect all` 会让多播 Thread 等到所有 target
  交活或到 deadline；沉默的 target 记为 skipped，不算婉拒。
- **observer**（`observer: true`）永远不会被路由选中。它每个周期收一条
  channel 摘要（不是每条消息），也可以主动发新单。observer 请放在 Root 或
  team 所在的机器；Root 离线时子机的摘要有 `partial` 标记。

**混合版本会诚实失败。** 每个 daemon 在 `initialize`、`/api/health` 和
`/api/snapshot` 里声明自己的能力。新客户端连到旧 daemon 时，如果它要用
channel、escalate、`collect: all`、team 目标或 team 身份，**在创建 Order 之前
就拒绝**：旧 daemon 可能静默改变收件人，一条警告不足以让人发现。observer 同
样按这个规则拒绝注册；`cafe team` 在动 worker 之前先做检查。混合升级期间，旧
主机收不到 observer 和只在非 default channel 的 agent 记录，因此不会把它们选
为投递目标。升级 cafe 后记得重启 daemon（`cafe daemon restart`）和 pi/Claude
会话；`cafe doctor` 会指出没有声明当前能力的 daemon。

## 聊天 connector（实验）

`cafe connector` 以**进程外 sidecar** 的方式运行 Customer connector：把平台消息变成 cafe Order，再把回答发回原频道。提供 mock connector 用于测试，**Discord** 是第一个真实平台。

```bash
cafe connector install packages/connector/mock   # 从源码仓库安装
cafe connector config mock ingestPort 4899       # 可选：用本地 HTTP 喂事件
cafe connector start mock
curl -s -X POST 127.0.0.1:4899 -H 'content-type: application/json' \
  -d '{"channel":"demo","user":"you","eventId":"e1","text":"cafe 是做什么的？"}'
cafe connector logs mock --follow                # 心跳和回复
cafe connector status mock
cafe connector stop mock
```

**Discord**（需要 bot token，并在 Discord Developer Portal → Bot 开启 **Message Content** 特权 intent）：

```bash
cafe connector install <cafe 包目录>/connector/discord   # 或源码仓库的 packages/connector/discord
cafe connector config discord token <bot token>         # 仅本人可读，不会回显
cafe connector config discord allowChannels '["1234"]'  # guild/channel/user id 白名单
cafe connector config discord allowGuilds   '["5678"]'
cafe connector start discord
cafe connector logs discord --follow
```

在 guild 里机器人只回答 @ 它的消息（`requireMention` 默认开）；`allowDMs` 打开私聊。回复发回同一频道，按 Discord 2000 字符上限切分；每段带稳定的 nonce，崩溃恢复重发不会把同一条回答发两遍。`allowGuilds`/`allowChannels`/`allowUsers` 默认为空 = 全部允许，共享服务器请设置白名单。安装时会把 `discord.js` 装进 connector 自己的目录（不是 cafe 的依赖）。

**对话。** 同一个频道（或私信）里的消息会接在同一个 cafe Thread 上，追问能保留上下文。频道空闲超过 `newThreadAfterHours`（默认 6 小时，从 Thread 最后一次活动算起）后，下一条消息会开一个新 Thread，标题就是这条消息。发送 `/new` 可以手动开新对话（`/new <问题>` 直接在新 Thread 里提问）；在服务器频道里照常先 @ 机器人。

**附件需要显式开启。** 设置 `cafe connector config discord allowAttachments true` 后，消息里的文件会被下载、上传到本地 daemon 并挂到 Order 上；Barista 只看到文字和本地路径，永远拿不到文件内容。由于消息里的 URL 属于不可信输入，只有当 URL 是 `https`、且主机名精确列在 `attachmentHosts`（默认 `cdn.discordapp.com`、`media.discordapp.net`）时才下载，单文件上限 `attachmentMaxMb`（默认 25）。开启附件后，只有文件没有文字的消息也会被接收。

connector 是一个目录：`cafe-connector.json`（name / entry / permissions / configSchema）+ 一个用 `@cafe/connector` 的 `defineConnector` 写的入口。状态在 `CAFE_HOME/connector-data/<name>/`，日志在 `CAFE_HOME/logs/connector-<name>.log`。`install` 复制目录并把 SDK 链接进它的 `node_modules`；SDK 随发布包分发（`connector/`），所以从已发布 cafe 安装的 connector 也能解析 `@cafe/connector`。connector 由监管器托管：意外退出会退避重启，1 分钟内退出 5 次则停在 `crashed`（看 `cafe connector logs`），不会无限重启。可用 `CAFE_CONNECTOR_MAX_RESTARTS` / `CAFE_CONNECTOR_WINDOW_MS` / `CAFE_CONNECTOR_BACKOFF_MS` 调整。

## 配置

`~/.cafe/config.yml`（可用 `CAFE_HOME` 覆盖目录）：

```yaml
mode: daemon               # daemon | root（改这个需要重启）
host: mac-mini             # 地址的一部分；改名见下方说明
port: 4777                 # 改端口需要重启
token: <shared token>      # 来自局域网的连接必须携带；来自 loopback 的连接免 token
advertise: 192.168.1.10    # 其他机器可达的地址；容器/NAT 里必须显式设置
root: 192.168.1.10:4777    # mode=daemon 时填写
router:
  model: anthropic/claude-haiku-4-5   # 走 pi 的 auth.json；不填则用规则路由
  fallback: rules          # rules | root（本地没有 LLM 时请 Root 代为路由）
  learn: true              # 参考最近 7 天的婉拒记录，在描述同样匹配的 Barista 之间排先后
discovery: true            # 局域网 mDNS：Root 应答，未配 root 的 Daemon 自动查找
retention:
  days: 90                 # 可选；不设则永不自动清理，用 `cafe prune --older-than N [--yes]` 手动清
```

**哪些配置会热生效**：`router.model`、`root` 会通过 `/api/reload` 应用到运行中的 Daemon；`mode`、`host`、`port`、`advertise`、`retention`、`discovery` 需要重启。`cafe config set` 会直接告诉你属于哪种（`applied` 或 `saved; restart required: cafe daemon restart`）；`cafe config diff` 列出文件与运行值的全部差异，`cafe config apply` 应用热更新项，`cafe daemon restart` 应用其余项。`cafe status` 一屏显示 daemon、router、root、流量、pending 配置和下一条命令。

`cafe root set <addr>` 和 `cafe config set <k> <v>` 会同时更新文件；`cafe root set` 还会更新正在运行的连接。容器或 NAT 里的 Daemon 要把 `advertise` 设成 Root 能访问的地址，否则 Root 不会记录一个不可达的回连地址。

同一局域网内，没配 `root` 的 Daemon 会通过 mDNS 自动找到 Root（只找到一个时才会自动连），`cafe root discover` 可手动查看；token 仍需手动设置。`cafe daemon install` 让 Daemon 开机自启、崩溃后自动重启（macOS launchd / Linux systemd --user），`cafe daemon uninstall` 撤销。详见 [`docs/specs/v2-3-discovery-autostart.md`](docs/specs/v2-3-discovery-autostart.md)。

路由主要看 Barista 的描述；`router.learn` 只是辅助：最近在类似问题上婉拒过的 Barista 会排到后面，但不会被排除，也不会盖过描述更匹配的 Barista。`cafe stats` 查看每个 Barista 最近 7 天回答、婉拒的次数和常婉拒的话题。详见 [`docs/specs/v2-1-routing-hints.md`](docs/specs/v2-1-routing-hints.md)。

## 验证与排障

```bash
cafe doctor               # daemon、身份、extension、skill、router、root 逐项检查，并给下一条命令
cafe daemon status
cafe agents               # 应该能看到自己的 Barista（address、role、status）
open http://127.0.0.1:4777/
```

“装了 extension，但 Web UI 里没有 Agent”按这个顺序查：

1. `cafe extension status`：pi 的 settings 里有没有 cafe 条目、omp 是否 link 成功；
2. 宿主要重启才会重新加载扩展；`cafe daemon status` 看 Daemon 是否在跑；
3. `cafe init` 确认当前目录有可解析的 `.cafe`；
4. `cafe doctor` 会把以上结果和下一步一起打印出来。

“有个 Agent，但哪个终端里都找不到它”：`cafe agents` 显示 `claude·bg`（Agents 页显示「后台会话」）的，是在后台运行的 Claude Code 会话（`claude --bg`）。接回这个会话后退出，或在会话里输入 `/cafe off`。

“刚重启后 `cafe status` 显示 `router: loading`”：LLM 路由在后台加载（通常不到一秒，偶尔几十秒）；这期间 Web、Agents 和 CLI 都能用，这时提的问题会等路由加载完再分派，不会失败。

“`cafe daemon start` 说端口已被占用”：另一个 cafe daemon（或别的程序）占着主端口（4777）或 TLS 端口（4778）。同一台机器上的第二个 Daemon 要单独设置 `port` 和 `security.tls.port`（例如 `cafe config set security.tls.port 4788`），报错会写明是哪一个。

只有端口上确实没有服务在听时，命令才会自动启动 daemon。如果检查因为别的原因失败（典型是沙箱屏蔽了 localhost，比如 Codex 的只读模式），会直接说明连不上 daemon，而不是再启动一个。

`cafe daemon stop` / `restart` 只会操作**当前 `CAFE_HOME`** 的 daemon：daemon 在 `/api/health` 里报告自己 home 的标识，属于别的 home 的 daemon（或没有 `config.yml` 的 `CAFE_HOME`）会被拒绝，而不是被关掉。只读命令不再在空的 `CAFE_HOME` 里生成 `config.yml`，只有 `cafe daemon start`（或 `cafe config set`）才会。加 `--json` 时，所有错误（包括命令拼错）都在 stdout 输出一个 JSON 对象（`{"error","message","suggestions"?}`），退出码 1。

`GET /api/health` 还返回 `startedAt` 和分清口径的指标（整表的事件权威计数 `eventAuthority` 已移到 `GET /api/metrics`，鉴权为 loopback 或 daemon token，避免 100 ms 存活探测去跑全表）：`*SinceStart` 是本次启动以来的累计，重启归零（`eventsSinceStart`、`appendBytesSinceStart`、`metaWritesSinceStart`、`metaBytesSinceStart`）；`*Total` 是库里的总量（`threadsTotal`、`indexedEventsTotal`）；`last*` 是最近一次操作的耗时（`lastSnapshotMs`、`lastSearchMs`）；`subscribedThreads` 是当前的 thread 订阅数。旧的不带口径的名字（`events`、`threads` 等）保留一个版本。

网络页的**测试连接**会说出具体原因（连接被拒、找不到主机、超时、token 不一致、证书问题），不再只说 "fetch failed"；保存一个中心节点连不上的地址时会明确提示，其他机器继续用上一个能连上的地址。如果这台机器连到中心节点的链路正常，即使中心节点直连不到它的地址，也会显示「在线」，并写明连不上的是哪个地址（只影响中心节点离线时的直连）。TLS 网络里地址显示为 `wss://…`，开启 TLS 之前记下的明文地址不再使用。

日志：`~/.cafe/daemon.log`（带时间戳，上限 16 MB，保留一份 `daemon.log.1`）、`~/.cafe/daemon.stdout.log`（启动阶段的原始输出）、`~/.cafe/logs/barista-*.log`；Thread 原文在 `~/.cafe/sessions/<date>/<threadId>.jsonl`。

### 地址与访问

- Daemon 只接受属于本机的 `Host` 头（`localhost`、`127.0.0.1`、本机 host 名、`advertise` 或其 IP）。被 DNS rebinding 骗进本机的页面会被拒绝，连静态文件也不给。
- 带外部 `Origin` 的请求不能写。写请求只有在 `Origin` 与本次请求到达时的 scheme、主机、端口完全一致时才放行——同一主机名换个端口或 scheme 也会被拒。Web UI 与 CLI 不受影响；`curl` / MCP 不带 `Origin`，照常可用。loopback 仍免 token，远程访问仍需 token。
- `advertise` 可以只写主机（`192.168.1.20`），也可以写 `host:port`；已经带端口时不会再拼一遍。`cafe root set` 与 `cafe connect` 会先校验再写盘（`POST /api/root` 同样拒绝畸形地址），所以停着的 daemon 不会被写进一个它解析不了的地址。
- **移除已经不用的机器（v4-8）。** 在中心节点上，离线机器的 Network 卡片有「移除」（CLI：`cafe host forget <host>`，可用 id、显示名或别名）。它把这台机器和它的 Agent 从 Network 页、`cafe doctor`、中心节点的 `knownDaemons` / `pinnedDaemons` / `hostNames` 里去掉，并通知其它机器丢掉它的地址、直连和 TLS pin（别的机器仍在用的 pin 会保留）。对话记录保留。这不是封禁：还持有 token 的机器再连上来会重新出现；要彻底挡住它，需更换网络 token（`cafe config set token <新值>`，之后每台机器都要用新 token 重连）。在线的机器会被拒绝（`host_online`：先在它上面停掉 cafe）。详见 [`docs/specs/v4-8-forget-host.md`](docs/specs/v4-8-forget-host.md)。
- 子机 `advertise` 从 Root 不可达（Docker/NAT）时不再污染直连：Root 只广播验证过的地址，用 `cafe host address`（或 Network 页「改地址」）可以固定一个可用地址。手工固定的地址要等可达性探测成功才会下发给其它子机；`cafe host address <host> --clear` 会回退到 Root 最后验证过的地址。
- `cafe ask` 支持 `--timeout <秒>`（默认不限），超时会取消该 Order；Ctrl-C 也会取消，不会留下 `thread_busy`。取消请求本身失败时会如实报告，不再谎称已取消。unicast Order 的目标只发心跳不回答时，10 分钟后自动关单。Thread 忙时追问可加 `--replace` 取消旧问题。对早于 daemon 200 条回放窗口的旧轮次执行 `cafe wait` 也会正常结束（daemon 会从 Thread 文件里读出该轮次的关闭事件）。
- 回答方是会委派的前门时，它自己的回复（「已派给 dev…」）会先关掉 Order，这时工作还没做完。`cafe ask` 和 `cafe wait` 会在委派工作运行期间继续等待，汇总一到就打印出来。所有子任务都结束后，最多再等 `--report-wait <秒>`（默认 120）；汇总仍未到时会如实说明，并给出之后查看的命令（`cafe wait <threadId>`）。中途停止等待不会取消任何东西（`--timeout` 仍以非零码退出；Ctrl-C 和 `--wait-timeout` 不会）。加 `--no-wait-report` 则在 Order 关闭时立即返回。MCP 的 `cafe_ask` 会在 `wait_seconds` 之内等待仍在运行的子任务。
- `POST /api/baristas` 只接受 `pi` / `omp` / `codex` / `claude`，不再接受任意可执行文件与 argv。
- **传输层安全（TLS，v4-6）。** 默认 `security.mode: tls`。Root 首次生成一次 CA（`~/.cafe/tls/ca.crt` + `ca.key`，0600），每个 Daemon 在 TLS 端口（`security.tls.port`，默认 4778）出示由它签发的叶子证书；Web UI 与本机 loopback 调用仍走明文 4777。`root` 填新机器能访问的 Root 地址。可直接用 TLS 监听地址，也可通过主端口发现 TLS 端口。在 Root 上运行 `cafe host invite` 获取一次性邀请码，再运行 `cafe config get token` 查看共享 token。在新机器上执行 `cafe connect <host:port> --token <token> --invite <code> --ca-fingerprint <pin>`，然后执行 `cafe daemon restart`。`cafe root show` 和 Web 设置会显示候选地址和指纹，两项凭据仅显示占位符。子节点在加入网络之前**完全不连 Root**，`cafe doctor` / `cafe daemon status` 会显示「还没加入网络」及原因，并按 5 秒到 5 分钟退避重试。TLS 网络里 Daemon 的地址是 `wss://<host>:<TLS 端口>`，所以子节点之间的直连也走 TLS；明文地址（手填的，或来自旧版本 Daemon 的）会先向对方查询 TLS 端口再升级，绝不按明文拨号。`GET /api/tls`（CA + TLS 端口）是公开的。校验 fail-closed，不会退回明文；接收方同样 fail-closed：开启 TLS 的 Daemon 会拒绝从明文端口进来的 Daemon 连接（子节点上行、直连），被拒的机器在 Network 页显示「未加密，已拒绝」，`cafe doctor` 的 `tls-links` 也会报出，直到它升级并以 `security.mode: tls` 重启。还在反复尝试的机器报 `fail`；10 分钟没再尝试的降为 `warn` 并写明时间（「29 分钟前被拒」），24 小时后自动忘掉，所以一次性的探测或已下线的机器不会让 `cafe doctor` 一直报红；`cafe daemon status` 给出同样的结论。开启 TLS 时，`cafe doctor` 报告的中心节点状态取自 daemon 自己的视角，不再自己去探测。CA 指纹是信任锚；逐节点校验是注册时记录的 Host ID + 公钥指纹绑定，每条 Daemon 链路连同精确 SAN 一起检查。叶子到期前会自动续期（剩余 21 天起，运行中每 5 分钟检查一次），**续期保留原密钥**，所以绑定在轮换后依然有效；`cafe daemon renew-cert` 可手动重签。叶子证书包含本机**所有** IPv4 地址（办公网、VPN、Docker 网桥，而不只是第一个）、`advertise` 以及 `security.tls.sans` 里额外的名字；之后才出现的地址（比如 VPN 后连上）会在 5 分钟内由运行中的 Daemon 自动重签，`cafe doctor` 会点名证书缺了哪个地址。本机发现不了的名字（域名、NAT 地址）用 `cafe daemon renew-cert --san <名字>` 添加：它记进 `security.tls.sans`，不用重启，子节点上也能用（会向 Root 申请）。若某台 Host 被刻意重装、密钥变了，重新注册它（Root 上 `cafe host invite`，该 Host 上 `cafe connect … --invite <code>`）。旧 config.yml 里的 `security.tls.pins` 仍能加载，但会被忽略。`security.mode: plaintext` 是显式的本地/隔离逃生口。详见 [`docs/specs/v4-6-tls.md`](docs/specs/v4-6-tls.md)。

**升级现有子节点。** 使用旧证书的子节点需要重新登记。先在 Root 上运行 `cafe host invite`，再在子节点运行 `cafe connect <root> --invite <code>` 和 `cafe daemon restart`。Root 上的 `cafe root show` 会显示可连接地址和 CA 指纹。等待登记期间，子节点仍可处理本地请求，`cafe doctor` 会给出登记步骤。

## 包结构

| 包 | 作用 |
|---|---|
| `packages/protocol` | 线协议类型与 zod schema、`Peer`（请求/响应/通知）、`CafeClient`（agent 侧客户端）、`.cafe` 查找 |
| `packages/daemon` | Daemon/Root、Registry、Router（rules / LLM）、Store、HTTP+WS 服务器、headless Barista supervisor |
| `packages/cli` | `cafe` 命令；`src/bridge/` 是 Codex / Claude Code Barista 的桥接，`src/mcp.ts` 是 `cafe mcp` |
| `packages/pi-extension` | pi 扩展：让 pi 成为 Barista（TUI 或 headless），并提供 `cafe_ask` 等工具 |
| `packages/web` | web UI（React 19 + Vite + Tailwind v4），构建后由 Daemon 托管 |
| `skills/cafe` | 给 Claude Code / Codex / pi 用的 skill |

## 开发

源码是 TS，直接靠 Node 的 type stripping 运行，无需编译。

```bash
npm install
npm run typecheck
npm run test:changed         # 第 1 层，每次改动后：只跑和 main 合并基点以来的 diff 相关的测试（按 import 图，含未跟踪文件）
npm test                     # 第 2 层，合并前跑一次：完整 vitest 套件（多 daemon 端到端测试，假 barista、假 LLM）；
                             #   worker 数随负载调整；与其他重型测试任务排队；失败文件单独重跑最多 2 次，
                             #   重跑通过的记为不稳定并追加到 tests/.flaky.jsonl
npm run test:stress          # 第 3 层，diff 涉及复制/存储时：多 Host 测试集在分支和合并基点上交替跑，只报基点没有的失败
npm run gate:release         # 第 4 层，发布前：完整套件、stress、页面门槛、routing:eval、authority drill、test:release
npm run build:web            # 构建 web UI → packages/web/dist
npm run perf:tls             # 同一个临时 daemon 上 TLS 与明文的开销对比（只出报告，不当门槛）

npm link --workspace @cafe/cli    # 可选：把 `cafe` 装到 PATH
cafe daemon start --root
cafe barista start --dir ~/code/some-repo
cafe ask "这个问题谁懂？"
open http://127.0.0.1:4777/
```

### 升级已有的源码安装

Daemon 是长进程：`npm run build:web` **不会**让正在运行的 Daemon 切到新代码。更新文件后必须重启：

```bash
git pull
source ~/.bash_profile          # Node ≥ 22.19（nvm）；直接 ssh 登录可能还是 Node 18
npm install
npm run build:web
npm link --workspace @cafe/cli
cafe daemon restart             # 必须：构建不会自动重载 daemon
cafe extension install --agent pi
cafe extension install --agent omp   # 可选；omp install 是 omp plugin install 的别名
cafe daemon status              # version 应与 package.json 一致
cafe status                     # 一屏看 daemon / router / pending 配置
cafe doctor
```

换 Node 版本（或移动仓库）后，`cafe daemon install`、`cafe mcp install`、`cafe claude install` 记录的绝对路径会失效，需要重跑。容器或 NAT 里要把 `advertise` 设成 Root 能访问的地址。正在运行的 pi / omp 会话要重启宿主才会加载新扩展。

发布（维护者）：`npm version <x.y.z>` → `npm run test:release`（打包、装到临时目录并冒烟测试，不调用模型）→ `npm publish ./release`。见 [`docs/specs/v2-7-publishing.md`](docs/specs/v2-7-publishing.md)。

## oh-my-pi

同一个 pi 扩展也能在 oh-my-pi（omp）里用：`cafe extension install --agent omp`，headless 用 `cafe barista start --dir <dir> --agent omp`。差异处理见 [`docs/specs/v2-6-oh-my-pi.md`](docs/specs/v2-6-oh-my-pi.md)。
