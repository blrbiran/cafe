# Cafe Round 191：遗留程序是可以随时查的状态；排队中的需求可以替换

状态：已评审，已实现。对应台账 #553、#552。取代 Round 190 设计的第 3 节。

## 0. 问题

**#553。** Round 190 在 `POST /api/team-stop` 里检查一次成员留下的程序。实测有三个问题：

1. **会劝人误杀。** 维护者机器上的 `omp __omp_worker_daemon`（`~/.omp/run/daemon`，`ppid=1`，已运行 22 小时）是 omp 自己的后台服务，由成员 `mon` 第一个拉起，带着它的环境标记。停掉 `mon` 会列出它，并给出 `kill <pid>`。它看起来由所有 omp 会话共用。
2. **只有一个入口会查。** 同步名册时删掉的成员、移除团队、`cafe barista stop`、崩溃后重启，留下的程序都不会列出。单独运行的 agent 没有团队标记，查不到。
3. **只说一次。** 错过那次输出就无处再查。

**#552。** `cafe ask --thread <id> --replace` 对排队中的需求有效（已实测：旧的作废，新的可以继续排队，只做新的），但指南和 `thread_busy` 都只说取消。

## 1. 定义（唯一的规则）

> 遗留程序：由本 Home 的后台 agent 启动、仍在运行，而启动它的那一代 agent 已经不在。

判断只在 `proc/leftover.ts`，逐条对应：

- **由本 Home 的后台 agent 启动**：环境里有 `CAFE_AGENT_RESUME_FILE=<home>/agent-identities/<64 位十六进制>.json`。supervisor 给每个后台 agent（团队成员和单独运行的）都设了它，它同时说明 Home 和 agent，取代原来四个标记的组合。Home 按真实路径比较，因为前台启动的 daemon 可能用别名。
- **不在当前运行之下**：祖先里没有本 daemon。daemon 自己、正在运行或正在退出的 worker 及其命令因此都被排除。
- **那一代已经不在**：该 agent 现在没有运行；或者正在运行，但程序的启动时间早于它的 guard。两个时间取自同一次 `ps`，严格小于，不需要余量。
- **不属于 agent 运行时自己**：它或任一祖先的程序名（或由 node/bun 启动时的脚本名）是 `pi`、`omp`、`codex`、`claude` 的不列。运行时的共用服务会再启动 MCP 服务和别的会话的命令，它们也继承标记，所以要看祖先。代价：成员特意放到后台的另一个 `claude` 也不列。漏报比劝人结束共用服务好。

不自动结束，理由不变：标记会被 tmux、编辑器、共用服务继承，标记不等于归属。

## 2. 结构

- `Supervisor.leftovers()`：先等所有正在停止的 worker（包括单独运行的）退出，最多宽限期，再扫一次进程表。`undefined` 表示没能检查。
- `GET /api/leftovers`，可选过滤：`rosterDir`（可重复）、`team` + `channel`（网页不知道目录）、`dir`（单独 agent，用 `agentKey` 判断，和停止它时同一规则）。返回 `{ leftover: [...] }`。没能检查、或 daemon 启动后还在清理上一代 worker 时，报 `unavailable`。
- 权限与 `GET /api/baristas` 相同（本机，或带 daemon token）。那个接口已经返回目录；远程网页本来就能停止团队，限本机会让它看不到结果。
- 查询在名册锁之外执行。查询失败不影响已经成功的停止：CLI 说“没能检查”，退出码仍是 0。
- 移除团队后查不到名册目录，所以 `DELETE /api/teams` 返回 `rosterDirs`。
- `POST /api/team-stop` 不再带 `leftover`。停止就是停止，查询就是查询。
- 每项：`{ pid, command, startedAt, dir?, member? }`。`dir` 是名册目录，或单独 agent 的目录。两者都从新变量 `CAFE_AGENT_DIR` 读，并列入 `WORKER_IDENTITY_VARS`。值经过百分号编码，不含空格：`ps` 不转义环境，含空格的值在哪里结束无法判断，后面的内容（例如 bash 导出的函数）会混进来。升级前启动的程序没有它，只在 `cafe doctor` 里列出。
- 读取方：
  - `cafe team stop`、`cafe team sync`、`cafe team remove`：只列这个名册的。
  - `cafe barista stop`：只列这个 agent 的。
  - `cafe doctor`：列全部，级别 `ok`（不是故障）。
  - 网页团队页：打开本机团队时和停止后读取，所以离开再回来仍能看到。
- CLI 的文字只在一个函数里。显示 pid、程序、成员、启动时间；不再给 `kill` 命令。
- `ps` 固定用 `LC_ALL=C.UTF-8 TZ=UTC`：没有 locale 时 macOS 会把中文路径打印成转义，中文 locale 下时间又读不出来。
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
- 中文目录加空 locale。

## 6. 看不到的情况

- macOS 不显示系统自带程序（`/bin/sh`、`/bin/sleep`）和改过进程标题的程序（如 `npm`）的环境，它们不会列出。因此空结果只表示“没有发现”，任何文案都不能说成“没有遗留”。
- 名册搬到新目录后，旧程序带着旧目录：`cafe team relocate` 当时会列出，之后只在 `cafe doctor` 里。在网页上移除团队后，团队页不再存在，也只在 `cafe doctor` 里。
- 脚本路径含空格时，显示的脚本名不完整；进程号是对的。
- BusyBox 的 `ps`（Alpine）没有 `lstart`，结果总是“没能检查”。
- daemon 是容器里的 1 号进程时，孤儿进程都挂在它下面，不会列出。

## 7. 评审结论

独立评审提出 12 条必改和建议，全部采纳，已写进上文。改变设计的有：运行时按祖先排除；同一次 `ps` 内比较启动时间，不用固定余量；等待范围包括单独 agent；启动恢复期间不回答；固定 `ps` 的 locale。4 条可选意见写在第 6 节，不处理。

实现评审 5 条：
- 目录和成员名会混进后面的变量内容，既泄漏又让停止命令漏报。已修，做法见第 2 节。
- 第一个参数是普通单词时也会显示，可能是密钥。已改为只显示像脚本路径的参数。
- 含 ` word=` 的目录被截断。随第一条一起修好。
- 脚本路径含空格时名字不完整。接受，写在第 6 节。
- `team relocate` 不列。已加。网页移除团队后看 `cafe doctor`，发布说明已写明。

## 8. 实现步骤

1. `proc/leftover.ts` 换成第 1 节的规则，先改测试。
2. supervisor：worker 记住自己的恢复文件和 `CAFE_AGENT_DIR`；`leftovers()`；`GET /api/leftovers`；`team-stop` 去掉 `leftover`，`DELETE /api/teams` 加 `rosterDirs`。
3. CLI：一个文字函数，四个命令和 doctor 使用。
4. 网页团队页改为读取状态。
5. 规则、指南、发布说明、代码地图。
