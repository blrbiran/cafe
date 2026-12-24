# Cafe Round 191：遗留程序是可以随时查的状态；排队中的需求可以替换

状态：待评审。对应台账 #553、#552。取代 Round 190 设计的第 3 节。

## 0. 问题

**#553。** Round 190 在 `POST /api/team-stop` 里检查一次成员留下的程序。实测有三个问题：

1. **会劝人误杀。** 维护者机器上的 `omp __omp_worker_daemon`（`~/.omp/run/daemon`，`ppid=1`，已运行 22 小时）是 omp 自己的后台服务，由成员 `mon` 第一个拉起，带着它的环境标记。停掉 `mon` 会列出它，并给出 `kill <pid>`。它看起来由所有 omp 会话共用。
2. **只有一个入口会查。** 同步名册时删掉的成员、移除团队、`cafe barista stop`、崩溃后重启，留下的程序都不会列出。单独运行的 agent 没有团队标记，查不到。
3. **只说一次。** 错过那次输出就无处再查。

**#552。** `cafe ask --thread <id> --replace` 对排队中的需求有效（已实测：旧的作废，新的可以继续排队，只做新的），但指南和 `thread_busy` 都只说取消。

## 1. 定义（唯一的规则）

> 遗留程序：由本 Home 的后台 agent 启动、仍在运行，而启动它的那一代 agent 已经不在。

判断只在 `proc/leftover.ts`，逐条对应：

- **由本 Home 的后台 agent 启动**：环境里有 `CAFE_AGENT_RESUME_FILE=<home>/agent-identities/<64 位十六进制>.json`。supervisor 给每个后台 agent（团队成员和单独运行的）都设了它，它同时说明 Home 和 agent，取代原来四个标记的组合。
- **不在当前运行之下**：祖先里没有本 daemon。daemon 自己、正在运行或正在退出的 worker 及其命令因此都被排除。
- **那一代已经不在**：该 agent 现在没有运行；或者正在运行，但程序的启动时间早于这次启动（`lstart` 精度为秒，跨平台有误差，留 2 秒余量，宁可漏报）。
- **不是 agent 运行时自己的程序**：程序名（或由 node/bun 启动时的脚本名）是 `pi`、`omp`、`codex`、`claude` 的不列。代价：成员特意放到后台的另一个 `claude` 也不列。漏报比劝人结束共用服务好。

不自动结束，理由不变：标记会被 tmux、编辑器、共用服务继承，标记不等于归属。

## 2. 结构

- `Supervisor.leftovers(rosterDir?)`：先等正在停止的 worker 退出（最多宽限期），再扫一次进程表。`undefined` 表示没能检查。
- `GET /api/leftovers`，可选 `rosterDir`，或 `team` + `channel`（网页不知道目录）。返回 `{ leftover: [...] }`；没能检查时报 `unavailable`。
- `POST /api/team-stop` 不再带 `leftover`。停止就是停止，查询就是查询。
- 每项：`{ pid, command, startedAt, dir?, member? }`。`dir` 是名册目录，或单独 agent 的目录。后者今天在环境里没有，新增 `CAFE_AGENT_DIR`，仅用于显示；升级前启动的程序没有它，显示为“一个后台 agent”。
- 读取方：
  - `cafe team stop`、`cafe team sync`、`cafe team remove`：只列这个名册的。
  - `cafe barista stop`：只列同一目录树里的单独 agent 的。
  - `cafe doctor`：列全部，级别 `ok`（不是故障）。
  - 网页团队页：打开本机团队时和停止后读取，所以离开再回来仍能看到。
- CLI 的文字只在一个函数里。显示 pid、程序、成员、启动时间；不再给 `kill` 命令。
- 隐私规则不变：带环境的 `ps` 输出不离开 `leftover.ts`；命令只取程序名和像脚本路径的第一个参数。
- 开销：只在有人查时执行两次 `ps`，本机约 0.1 秒。不轮询，不入库。

协议号不变：agent 与 daemon 之间的消息没有变化，只有本机 HTTP 接口变化，CLI、网页与 daemon 同版本发布。

## 3. 排队说明（#552）

`thread_busy` 同时给出取消和替换两条命令。指南说明用 `--replace` 修改排队中的需求或改成紧急；网页上仍是停止后重发。不把追问自动当成替换：追问常常是补充，自动替换会丢掉原来的需求。

## 4. 不做

自动结束；端口显示；网页替换按钮；新页面；归属数据库。

## 5. 验证

- 真实子进程：团队成员、单独 agent、别的 Home、运行中的 agent 自己和它的命令、上一代留下的、运行时自己的服务、带空格的目录、`ps` 失败。
- 端到端：CLI 停止、同步、移除、单独停止、doctor；网页停止后与重新打开。
- 跨机器排队（子机到子机，经过中心），排队时间超过工作时限。
- 维护者机器上只读运行：66543 不再列出。
