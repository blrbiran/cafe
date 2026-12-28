# 团队与频道

[项目首页](../../README_zh.md) · [English](teams.md) · [让团队完成一个目标](team-goals_zh.md)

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
cafe team stop repo        # 在任何目录按团队名操作（start、sync 也可以）；stop 和 start 遇到同名成员时按成员处理
cafe team remove <team>    # 停掉托管成员并删除名册；请先关闭仍打开的团队终端
```

`cafe team sync` 会在本机应用名册：符合条件的新成员或重新加入的 headless 成员会启动，之前由人用 `team stop` 停掉的成员保持停止。应用前用 `--dry-run` 查看变化；预览不改运行中的名册或进程。重启 Daemon 会恢复上次已应用的名册，后台成员接着做：没开始的需求、Pi 或 oh-my-pi 的对话、已经派出去的工作都会继续；正在做的那一单会失败，因为它可能已经改了东西。人停止成员则相反，这些都到此结束。如果文件写错了，`sync` 和 `start` 会拒绝并说明要改哪里，运行中的团队继续使用上次已应用的名册；`cafe team stop` 照常可用。

Git 仓库中的 team `.cafe` 是运行时名册。把它加入 `.gitignore`，避免合并分支时恢复旧名册；`cafe init` 会提示命令，文件仍被跟踪时 `team start/sync` 也会警告。

未显式传 `--dir/--team-dir` 时，`team status/start/sync` 会从当前目录向上找最近的可读 team 名册，并报告跳过的坏副本及行列号；显式目录仍严格使用指定路径。`cafe doctor` 会提示它回退到的父目录名册。

TUI 成员用 `CAFE_TEAM_MEMBER=<名字> CAFE_TEAM_DIR=<名册目录>` 启动会话来注册；
pi/omp 里 `/cafe-team` 可以查看名册。续接时如果 Cafe 提示缺少成员身份，运行
`/cafe-team <名字>` 取得启动命令，再从 shell 运行它来续接。Codex TUI 用 `cafe barista run --agent codex
--tui --dir <目录> --member <名字> --team-dir <目录>`。
TUI 成员的权限由终端管理。Cafe 会忽略旧名册中的 TUI `access` 设置，
并在 `cafe doctor` 和 `cafe team sync` 中指出哪些成员可以移除该字段。
扩展加载时会自检 cafe 工具能否在当前运行时（pi/omp）接收自己的参数；不能时
`cafe team status` 会在该成员后标出 "cafe tools unusable on this runtime"，`cafe doctor`
给出 `tools` 警告和下一步，不会把它显示成正常空闲的成员。
托管的 headless 成员仍按配置限制权限。只读的 Pi/OMP 成员只能调用只读工具，其他调用由 Cafe 在成员进程内拒绝。

**headless 成员能做什么。** 没写 `access:` 时，目录独占的干活成员
（上例的 dev1、t1）**可以运行命令、修改文件**：pi/omp 以你的身份带内置工具启动
（不限于 `dir`），但只加载 Cafe 扩展，不加载本机安装的其他扩展（pi 也不连接 MCP
服务器；omp 没有对应开关，已配置的 MCP 服务器仍会连接，但只读成员用不了它们的工具）。由扩展提供的模型
provider（包括 pi 内置的 llama.cpp）对 headless 成员不可用，请把默认模型设为
`models.json` 里的 provider。Cafe 按文件名或可执行文件所属的安装包识别 pi/omp；
识别不了的包装脚本不做隔离。Codex 使用 `workspace-write` 沙箱，Claude Code 启用 `Edit` 和 `Write`。前台和
observer 默认只读；目录与其他成员（终端、写权限成员或另一个干活成员）相同或嵌在
其中的干活成员也默认只读——给它一个自己的目录即可，例如一个 git worktree。只读
的 pi/omp 没有 shell（只有 read、grep、find、ls 和 cafe 工具），它的 playbook
会如实说明，不会要求它跑测试。显式的 `access: read-only` / `access: write` 总是
优先。`cafe team start/sync` 会列出谁拿到了哪种默认值，`cafe team status` 逐个成员显示。

成员可以在 `mode: tui` 和 `mode: headless` 之间切换，也可以换目录或移除。如果它的终端
还开着，`cafe team sync` 会指出是哪个进程，请你先关掉它，避免两个 agent 写同一个目录。

**channel 是消息范围，不是权限边界。** Feed 顶部有 channel 切换，composer 会
显示 `→ #channel`；`cafe ask --channel <名字>` 可以发到别处。成员自己发起的新
问题默认落在它的 home channel（它列出的第一个）。

**团队只有一个前台。** `to: <team>` 只发给 orchestrator，不再组播；在 team
channel 里不带 `to:` 的新消息也一样。已注册的成员通过 Cafe 工具用名册名或职责派单，
目标始终在自己的团队内。目标不可用时会提示。如果要跨团队，或从 shell 以请求人
身份直接发给某个成员，从 `cafe agents` 或 `cafe team status` 查当前完整地址。要叫醒全队必须
显式 `broadcast: true`，且团队广播只发给该团队。多个团队共用同一频道、
无法确定归属时，需要明确指定目标。追问只发给上一轮最终回复的人（没有则发给上一轮的
targets）；若上一轮有多个收件人可接续，请明确指定收件人。都不在线时报 `responders_offline`，不再退回 rules/LLM 路由。

已经能独立验收的子任务一交付，就可以交给评审、测试，不用等无关的并行工作。并行成果合并后仍要验证合并结果。

成员注册时会在返回值里收到一份 **team playbook**（自己的职责、名册、怎么派单/
汇报/追问）。`.cafe` 名册变化时，在线成员会收到一条简短的 `team/roster` 注记
——不是 Order，也不会触发一个 turn。`cafe team stop` 只停 worker，名册保留。它会列出已停止的后台成员留下的、还能找到的程序（例如预览服务），但不会结束它们，因为可能有人正在用。`cafe team sync`、`cafe team remove` 和 `cafe barista stop` 也会列出；之后在 `cafe doctor` 和团队页还能看到。有些程序 Cafe 看不到，例如 macOS 上的系统自带程序（如 shell 循环）。

- `escalate`：Barista 可以就“正在处理的那张单”向当前 Order 的发单方追问。这会创建同一
  channel 下、带 `parentThreadId` 的子 Thread，绝不退回路由或隐式广播。
  Pi/OMP 成员在处理当前单时可调用 `cafe_ask({ body, escalate: true })`。Codex 和 Claude Code 成员没有这个工具：
  它会把需要你决定的事写在回答里，你在同一对话追问，它就接着原来的会话继续。
- `collect: all`：`cafe ask --collect all` 会让多播 Thread 等到所有 target
  交活或到 deadline；沉默的 target 记为 skipped，不算婉拒。
- **observer**（`observer: true`）不参与自动路由，但可以回答明确发给它的单。它每个周期收一条
  channel 摘要（不是每条消息），也可以主动发新单。observer 请放在 Root 或
  team 所在的机器；Root 离线时子机的摘要有 `partial` 标记。普通摘要不启动
  模型回合；失败、处理某单时等待输入和显式点名可唤醒 observer，已停止任务的工作不会唤醒它；不属于任何单的等待只在 observer 终端提示人，不唤醒模型。例行发现留到有明确请求时汇总。
  补充复核仍在等时，前门可以先交付已核实的结果。明确要求的审查或批准仍是交付条件。
  只有前门现在必须采取行动时才单独发通知。要写台账，需给 observer 独立
  目录和 `access: write`；Pi/OMP 写权限不受 `dir` 限制。

线协议不同的 daemon 和客户端会拒绝连接。升级后，已打开的 Pi 和 Claude Code 会话会自己加载新版本；oh-my-pi 会话需要重启。参见[跨协议升级](operations_zh.md#跨协议升级)。
