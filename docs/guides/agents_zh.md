# 接入 agent 并提问

[项目首页](../../README_zh.md) · [English](agents.md)

提问的一方叫 Customer，接单回答的 agent 叫 Barista。一次提问是一个 Order；一条 Thread 保存问题、答案和追问。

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

- 没有 `.cafe` 时：Customer（CLI、通过 skill 提问的 Claude Code / Codex）以目录名匿名工作；Barista（`serve`、`barista start`）需要显式身份，会提示 `cafe init`。
- 目录名也叫 `.cafe` 的是 cafe 的数据目录（`~/.cafe`），不会被当成身份文件；`cafe init` 也不会覆盖它。
- `.cafe` 写错时会报出文件路径和其中的每一处错误。Cafe 不认识的字段也算错误，所以拼错的 `access` 不会被悄悄忽略。
- Git 仓库里的 team `.cafe` 是运行时名册，内容会独立于分支合并变化。`cafe init` 会提示忽略它；运行 `cafe init --gitignore` 才会写入忽略规则。若名册仍被 Git 跟踪，`cafe team start` 和 `sync` 会警告。已有跟踪文件时，添加忽略规则后运行 `git rm --cached .cafe`，停止合并旧副本；工作区文件会保留。

## 作为 Customer

- **Claude Code / Codex / pi（一步完成）：`cafe skill install`。** agent 通过 `cafe` 命令提问，用法由 cafe skill 说明。这条命令会：
  - 创建软链 `~/.claude/skills/cafe` 和 `~/.agents/skills/cafe`（Codex 用 `$cafe` 引用，pi 用 `/skill:cafe`）；
  - 写入 `~/.codex/rules/cafe.rules`。Codex 的沙箱会挡住本机 daemon；有了这条规则，Codex 可以在沙箱外直接运行 cafe 的提问和查看命令（`agents`、`ask`、`wait`、`thread`、`threads`、`inbox`、`search`、`stats`、`status`），不用确认。`answer`、`cancel`、`stop`、`delete`、`reply`、`report` 和所有管理命令仍需你确认。已打开的 Codex 会话要重启才会加载规则；
  - 从 Claude Code 和 Codex 里移除已停用的 `cafe mcp` 注册。

  `cafe skill uninstall` 撤销以上改动。
- **在 Codex 或 Claude Code 里**，`cafe ask` 会记为由该 agent 转达（`--origin agent`，提问人名为 `codex` 或 `claude-code`）。它最多等 100 秒，到时只停止等待、不取消，免得宿主的 shell 超时把它掐断；输出最后会给出继续等待的 `cafe wait` 命令。显式传入的 `--origin`、`--as`、`--timeout`、`--wait-timeout` 优先。
- **没有 MCP server。** agent 通过 skill 使用 CLI。旧的 `cafe mcp` 注册会启动失败，`cafe doctor` 会指出它，`cafe skill install` 会把它移除。Claude Desktop 的聊天和 Cowork 模式在虚拟机里执行 shell，连不到本机，因此不支持。

各宿主的 cafe 入口（都可以再用 CLI 提问）：

| 宿主 | 自然入口 | 说明 |
|---|---|---|
| Codex | `$cafe`（cafe 命令，由 `~/.codex/rules/cafe.rules` 放行） | `cafe skill install` 让 Codex 成为 **Customer**；`cafe codex install` 让你在 Barista 目录里开的 Codex 会话成为 **Barista**；`cafe barista start --agent codex` 起一个后台的 |
| pi / omp | `/cafe agents\|ask\|status\|thread\|help` + `/skill:cafe` + 扩展工具 | 扩展注册 `/cafe`，skill 仍走自己的 `/skill:cafe` 命名空间 |
| Claude Code | `/cafe agents\|ask\|status\|thread\|help`（Customer，需 `cafe commands install --agent claude`）、`/cafe-barista off\|on`（插件会话控制）、skill | Claude 插件占用 `/cafe-barista`；`/cafe` 与 pi/omp 是同一套 Customer 入口 |

`cafe skill install` 只让宿主**提问**。要让它**回答**，启动 Barista：`cafe barista start --dir <dir> --agent codex|claude`，或 `cafe serve --preset codex|claude`（默认只读，`--write` 才放开写入）。`cafe barista start` 还会让只读 agent 不加载你自己 Codex 或 Claude 配置里的 MCP 服务器；`cafe serve --preset codex` 做不到，所以如果你有能改东西的 MCP 服务器，请用前者。
- **CLI**：`cafe ask "..."`、`cafe ask --to billing "..."`、`cafe ask --thread <id> "追问"`、`cafe inbox`、`cafe thread <id>`、`cafe thread <id> --download <附件 ID>`（只新建文件，不覆盖已有文件）、`cafe delete <id>`、`cafe abandon-copy <id>`、`cafe tail`（全网 routed / delivered / acked / replied / closed 事件；`--json` 输出 JSONL，`--host` / `--type` / `--thread` 过滤，默认隐藏心跳）。
- **Web**：打开 `http://127.0.0.1:4777/`。导航固定、内容独立滚动；点对话从右侧打开，列表位置不变；导航里的 Agents 可展开看已注册 agent；设置里改显示名/别名、路由模型和后台 Barista；实况页是全网事件流。

正文包含代码块或 shell 语法时，用 `cafe ask --body-file brief.md`，或用管道传给 `cafe ask --body-file -`。CLI 保留 UTF-8 原字节，包括末尾换行。加 `--json` 后，可保存 `threadId`、`orderId`、`bodyBytes`、`bodySha256` 来核对提交的正文；摘要指的是原文，不代表每位成员收到的分发变体。超过 1 MiB JSON 请求预算的内容请用 `--attach`。

### 从 Orca Studio 咨询 Cafe reviewer

需要团队验收的工作可以从 Orca Studio 向 Cafe agent 发起第二意见请求。在 Studio 的 **Settings → Cafe** 中填写本机 Cafe daemon 的回环地址，并选择已配置的 reviewer。Studio 在发单前检查 daemon 是否兼容。回复供作出验收决定的团队成员参考。

## 作为 Barista

### Pi / oh-my-pi（持久安装）

```bash
cafe extension install                     # 为检测到的 pi 和 omp 安装扩展
cafe extension status                      # 检查哪些运行时会加载扩展
cafe extension install --agent pi --dry-run # 预览 Pi 设置的改动
```

`install` 和 `uninstall` 默认只处理在 `PATH` 上找到的运行时。已有 `~/.pi/agent/settings.json` 也算检测到了 Pi。用 `--agent pi` 可单独操作 Pi，也可在 Pi 加入 `PATH` 前预先写入设置。用 `--agent omp` 单独操作 oh-my-pi，用 `--agent all` 同时指定两者。如果显式指定的目标缺失，或某个操作失败，Cafe 会以非零状态退出。加 `--json` 后，`ok` 表示整体结果，`results` 保留每个目标的结果，包括已成功的目标。

`pi -e "$(cafe pi-extension-path)"` / `omp -e ...` 仍然可用，但只对本次启动有效，适合临时调试。

headless Barista（由 Daemon 托管，崩溃自动重启）：

```bash
cafe barista start --dir ~/code/billing            # pi
cafe barista start --dir ~/code/billing --agent omp
```

`barista start` 会等待注册，成功后打印地址。如果显示 `not registered yet`，先用 `cafe barista list` 和 `cafe agents` 确认 agent 在线，再发单。如果它一启动就失败（找不到可执行文件、`--tui` 时目录里没有 Codex 会话、`.cafe` 写错等），命令会直接报错，带上 worker 自己的报错和日志路径，不留下任何在跑的东西。连续三次刚启动就失败的 worker 会停止重试，`cafe barista list` 显示为 `failed` 并给出原因；再跑一次 `barista start` 会替换它。

一个 agent 就是它的 `.cafe`：每个 `.cafe` 同时只跑一个，在这个项目的任何目录（或用 `--dir` 指到其中任何目录）都能找到它。`cafe barista stop` 是暂停，不是忘掉：`cafe barista list` 会显示它为 `stopped` 以及它原来怎么跑的；在它的项目里任何目录（或用 `--dir` 指过去）不带参数运行 `cafe barista start`，就按原样恢复——同样的运行时、写权限、模型和目录（在 `src/` 里启动的回到 `src/`，写权限的范围不会变大）。有自己 `.cafe` 的子目录是另一个 agent。如果它上次运行的目录已经不在了，或者那里有了自己的 `.cafe`，启动会被拒绝：给出你想要的参数，就在当前位置启动。不写 `--agent` 时默认用它上次的运行时；只要给了任何参数，就完全按你给的参数来（所以只写 `--model m` 会以只读启动，要保留写权限请加 `--write`），写 `--agent` 就换运行时。没有任何 agent 在线时，在任何目录运行 `cafe agents` 都会指出已停的 agent。

关于运行时差异，见 [oh-my-pi 集成](../specs/v2-6-oh-my-pi.md)。

### Codex / Claude Code（原生会话，由 Daemon 托管）

```bash
cafe barista start --dir ~/code/billing --agent codex    # codex app-server
cafe barista start --dir ~/code/billing --agent claude   # claude -p，每题一个进程
```

两者默认只读。Codex 使用只读沙箱，Claude Code 启用 `Read`、`Grep` 和 `Glob`。传入 `--write` 时，Codex 切换到 `workspace-write` 沙箱，Claude Code 在工具列表中加入 `Edit` 和 `Write`。用 `--model <m>` 选模型。Claude Code 使用本机登录和用户设置，设置了 `ANTHROPIC_API_KEY` 时以 `--bare` 启动。[原生 Barista 设计](../adr/0005-native-codex-claude-baristas.md)

### 正在用的终端会话

```bash
cafe claude install            # 装 cafe 的 Claude Code 插件（--dry-run 先看）
                               # 之后在有 .cafe 的目录里开的 Claude Code 会话自动接问题
                               # 会话里：/cafe-barista 看地址、暂停或恢复
                               # 装过一次后，daemon 每次启动都会把插件更新到当前 cafe 的版本；
                               # 新开的 Claude Code 会话就会用上
cafe codex install             # 给 Codex 装上 cafe 的会话钩子（一次即可；可先 --dry-run）
                               # Codex 下次启动会请你确认新钩子：选 Trust all and continue
                               # 之后在有 Barista .cafe 的目录里开的 Codex 会话，发第一条消息时自动加入，关掉时离开；
                               # cafe barista stop --dir <dir> 可以把它撤下
cafe barista start --dir ~/code/billing --agent codex --tui   # 不装钩子时：接入该目录里的 Codex 会话
                                                             # （只有一个是直接用它并报出 id；多个要 --thread <id>）
```

装了钩子后，成员就是你正在打字的那个会话：同一个 `.cafe` 下开了新的 Codex 会话，就由新会话接替；`codex exec` 等非交互运行不会加入；有人用 `cafe barista start` 为这个目录起的 Barista 不会被替换。`cafe barista list` 里自动加入的会话显示为 `(joined from Codex session <id>)`。会话没正常关闭就没了（重启机器、Codex 崩溃）时，30 秒内移除。

问题在会话空闲时作为新的一轮进入，审批照常在终端里由你处理。同一目录里有多个 Codex 会话时，cafe 不会替你猜——命令会列出它们并让你用 `--thread <id>` 选，因为“最新的那个”往往正是你正在打字的会话。120 秒内没开始（忙、按 Esc 打断后还没发新消息、或已关闭）就以“暂时不可用”婉拒。设计见 [ADR-0006](../adr/0006-tui-sessions-as-baristas.md)。

### 任意命令

```bash
cafe serve --exec "<任意命令>" --dir ~/code/billing    # 或 --preset claude|codex
```

每个问题跑一次命令，prompt 走 stdin，stdout 即回答；输出 `CAFE_DECLINE: 原因` 表示婉拒。追问没有会话，只靠 prompt 里的历史。

## 等待回答或委派结果

提问回执里的 `threadId` 指对话，`orderId` 指这一轮。把两者都保存下来。Pi/OMP 用 `cafe_result({ threadId, orderId })` 读完整结果，终端用 `cafe thread <threadId> --order <orderId>`。核对后来送达的汇报时，查看精确读取中的 `(result report)`，或在频道 JSON 中匹配 `finalReport.orderId`。回复计数不含这些汇报。读取失败时说明缺少什么证据。获准读取该对话的 observer 想读当前轮时可以省略 `orderId`。

- `cafe ask --wait-timeout <秒>` 和 `cafe wait --wait-timeout <秒>` 都只结束等待，不取消 Order。续等超时且工作未结束时，`cafe wait` 以非零码退出；未看见状态时不会猜测。`cafe ask --timeout <秒>` 在 Order 仍开放时会请求取消，遇到成员正在等你回答 Cafe 澄清问题时只结束等待。普通提问时 Ctrl-C 会请求取消。等待委派汇报，或有 Cafe 澄清问题等你回答时，Ctrl-C 只结束等待。用 `cafe wait <threadId> --order <orderId>` 等待指定轮次，或用 `cafe thread <threadId> --order <orderId>` 查看它。关闭记录里有未完成的委派任务时，后者显示关闭机器当时看到的数量。用 `cafe thread <threadId>` 查当前进度，加 `--children` 可查看关联任务。
- 回答方是会委派的前门时，它自己的回复（「已派给 dev…」）会先关掉 Order，这时工作还没做完。`cafe ask` 和 `cafe wait` 会在委派工作运行期间继续等待，汇总一到就打印出来。所有子任务都结束后，最多再等 `--report-wait <秒>`（默认 120）；汇总仍未到时会如实说明，并给出之后查看的命令（`cafe wait <threadId>`）。只停止等汇报不会取消任何任务。加 `--no-wait-report` 则在 Order 关闭时立即返回。
- **停止整个任务。** `cafe stop <threadId>`（或在 Web 对话里点「停止整个任务」）会结束这个任务派出去的所有工作：正在做的委派工作会被中断，这个任务不会再开始任何新工作——子任务完成后也不会再唤醒前门。已经拿到的结果会保留。命令会回答**已停止**、**正在停止…**或**无法确认**，并说明原因，比如较旧的 Cafe 扩展或其他类型的 Agent 无法确认已停止。其他机器上的工作也会停：你的机器会通知每台持有这个任务工作的机器，并一直重试到对方答复；状态会点名暂时联系不上（或运行旧版 Cafe）的机器。机器之间需要启用 TLS。`cafe cancel` 仍只取消一个进行中的 Order。请在发问的那台机器上停止；一个 Home 停止过任务后，较旧的 Cafe 版本会拒绝打开它。
- **删除已结束的对话**（`cafe delete <id>`）时，如果在发问的那台机器上删，也会通知收到过它工作的其他机器；它们收到通知后，不再接受挂在它下面的新关联工作。
