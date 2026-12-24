# Cafe Round 189：身份、求澄清、团队启停与凭据

状态：已独立评审（17 条意见，结论见 §10）。对应台账 #546–#553。范围内允许改写旧判据。

## 0. 不变的边界

- loopback 上的进程视为同一个用户（ADR-0008）。本文的“身份”只用于归因，不增加任何权限。
- 权限只由凭据决定：owner key 代表本 Home 的人，operator key 代表本机操作者，WS 连接加恢复证明代表 agent。
- 协议保持 11：不删除旧端点能收到的字段，新增的请求头和端点只由同一版本的 CLI/Web 使用。

## 1. 谁在提问（#550）

### 问题
CLI 只看 `CODEX_THREAD_ID` 和 `CLAUDECODE`。omp 给子进程也写 `CLAUDECODE=1`，所以成员 orch 的提问记成 `claude-code`，看不出是谁。

### 方案
两件事分开：
1. **运行时种类**由环境变量判断，表驱动，顺序为 `CODEX_THREAD_ID` → `OMPCODE=1` → `PI_CODING_AGENT` → `CLAUDECODE=1`，得到 `codex`/`omp`/`pi`/`claude-code`。派生 daemon 时从同一张表删标记。
2. **具体是哪个 agent**由进程祖先判断。每个 agent 注册时已带 `pid`（pi/omp 是自己，Claude TUI 是 Claude 进程，后台 Codex/Claude 是 Bridge，它是引擎的父进程）。CLI 在 `ask` 时发请求头 `x-cafe-caller-pid: <自己的 pid>`；daemon 读一次进程表，沿父进程向上找，最近的、在线的本机注册 agent 就是提问者，写入 `via: { id, address }`。

`from.address` 仍是种类（`omp@host`），`via.address` 是成员（`orch#1@host`）。Web 已按 `via ?? from` 显示。不把 `from` 写成成员名：它会和名册重名，被误判为收件人。

### 条件
- CLI 只在来源是 agent、没有显式 `--via`，并且对方就是本 Home 在本机运行的 daemon 时发送：地址是 loopback、`homeId` 相同、`/api/health` 的 pid 等于本机锁文件的持有者。只看 `homeId` 不够：它是路径的哈希，两台同用户名的 Mac 相同，`ssh -L` 会错配。
- daemon 只接受 loopback 的该请求头，且值为正整数；只匹配经 loopback 注册的 agent（容器里的 agent 另有 PID 空间）；走到 PID 1 为止。找不到时照旧没有 `via`，绝不因此拒绝提问。
- 进程表用 `/bin/ps -A -o pid=,ppid=` 异步读取，本机约 35 ms，1 秒超时，只在带该请求头时执行。
- 自动路由、广播、团队入口和按职责寻址（代码评审后补上）把 `via.id` 对应的已注册 agent 当作提问者，不把问题派回给正在等答案的自己；显式写自己的地址不受影响。这只影响派给谁，不涉及权限，所以客户端自报的 id 也无害。
- pi/omp 收件人看到的“未经验证”改用统一判断 `relayUnverified`。
- 改写规则“来源只记录、不推断”：`origin` 仍由调用方给出，`via` 可由 daemon 从进程关系得出，仍不从文字猜。

### 为什么不用会话编号
会话编号会因 `/clear`、`/new`、恢复会话而变；后台 Codex/Claude 每个 Thread 一个会话，注册时还没有编号；还要改注册协议。`pid` 已经在注册信息里。

### 已知不覆盖
Codex TUI 的命令由共享 app-server 运行，不在 Bridge 之下；tmux 等脱离父进程的命令也查不到。它们只有种类，没有 `via`。容器或 `ssh -R` 进来、又走 loopback 的 agent 理论上仍可能错配 PID，接受。

## 2. 谁能操作这件工作（#547）

- `ownsHumanOrder` 去掉 `order.origin === "agent"`。`human-owner:<orderId>` 只在 HTTP 请求带有效 owner key 且是普通 Order 时写入，agent 的 WS 请求没有它，因此它本身就是完整的判据。`report`、`--delegate`、线程忙时的 Notice 重试同时修好。
- 由 owner key 关联的子单仍归属这个人（`origin: human`），`via` 写明是谁发的。不改成 `agent`：那会断开父子关联（`linkedParent` 靠它），并让已完成的父工作变成“待汇报”。
- `not_owner` 的说明补 `next`：在提问的 Home 上重试，或在 Order 所在机器用 `cafe report --as <member>`。

## 3. 求澄清（#546）

- 删除 `cafe ask --escalate`：HTTP 请求没有 agent 身份，它从来不可能成功。协议字段 `escalate` 和 pi/omp 的 `cafe_ask({ escalate: true })` 不变。
- 团队说明只在成员有该工具时才写 `escalate: true`。判断只有一处：声明过 `toolFeatures` 就看声明；没声明时，运行时是 codex、claude、command 视为没有，其余视为有（离线成员的 `cafe team context`）。
- 没有工具的成员：把需要的决定写进回复并结束本轮；提问者在同一 Thread 追问；后台成员接着原来的会话继续，`serve --exec` 的命令会在提示里拿到历史。`buildPrompt` 用同一说法。
- 代价：这类问题不进 `cafe inbox`，那一轮显示为已回答。

## 4. 删除 `cafe serve --preset`

`serve` 只做一件事：每个问题运行一条命令。原生 Codex/Claude 只走 `cafe barista start|run`，权限、MCP、会话延续只维护一处。删 `PRESETS`、`preset()`、`--preset`、`--write`、引擎分支、`oneShot`。`--exec` 改为必填。旧选项按未知选项报错。推翻 Q136。取消时清理 Codex 命令的修复保留。

一并失去：每个问题一个全新会话、`.cafe` 的并发数（Bridge 固定为 1）、`--timeout`（单播另有默认期限）。需要这些的人自己写 `--exec`；文档不推荐 `codex exec`，它会带上个人配置里的 MCP。

## 5. 团队启停（#551）

### 接口
- `POST /api/team-stop`：`{ rosterDir, members? }` 或 `{ team, channel, members? }`。`members` 省略表示全部后台成员。返回 `{ team?, channel?, stopped, members, stillOnline }`：停掉的进程数、受影响的成员名、仍在线的终端成员名。
- `POST /api/team-start` 同样接受两种定位；`members` 省略表示全部成员。返回不变。
- 请求体是一个严格对象，两种定位都是可选字段，由处理函数要求恰好一种。
- 用 `{team, channel}` 定位时，由 daemon 用已有的名册所有者记录找到目录；找不到报 `not_found`。两个端点共用一个定位函数。不在 `/api/teams` 里暴露目录。
- 一次请求停多个成员：名字先全部校验，再写一次停止意图，最后结束进程。
- 旧的 `DELETE /api/baristas?team=1` 删除：只有同一版本的 CLI/Web 用它，旧版本不受支持。带 `team=1` 的请求明确报错，不会落到普通停止。
- 启动整个团队会清除成员的“已手动停止”；有成员被安全检查扣住时整个请求被拒，原因照实显示。

### CLI
- `cafe team start|stop [team | members...]`、`cafe team sync [team]`。定位只在 `locateRoster` 一处：第一个参数若不是当前名册的成员，且是本机同步过的团队名（包括已停止的），就选中该团队，其余参数是成员；当前目录没有名册、名册损坏或是副本时也能按名字选中；同名多个团队时报 `ambiguous_team` 并列出 `--dir`。start 和 stop 时成员名优先于团队名；sync 不接受成员，只认团队名。当前目录是未同步的同名克隆时，团队名指正在运行的那个。
- `team stop --json` 返回 `{ team, rosterDir, stopped, members, stillOnline }`。

### Web
团队抽屉加“停止后台成员”和“启动后台成员”，只对本机发布的团队显示，终端成员在线时也可用。停止保留名册，与“移除团队”不同。停止不弹确认：可以随时启动恢复。设置页停止单个成员改用新端点。

## 6. 配置比对（#549）

- 比较的键由 schema 叶子推导，只列例外：`aliases`、`legacyAliases` 和所有映射型键（由 daemon 自己写入并同时更新内存，`config set` 也拒绝它们；`security.tls.pins` 已废弃）。
- 比对的输入取整个 `this.config`，再覆盖实际生效的值（mode、host、CA 指纹），不再手抄清单；`/api/config` 返回的公开内容仍是明确列出的字段。
- 指纹先规范化、`sans` 按集合比较，避免一直显示有差异。
- `token` 参与比较，差异里的值写成 `(hidden)`；`/api/config` 仍不返回 token。
- `daemon renew-cert --san` 立即生效，不得显示为待生效。

## 7. 本机密钥（#548）

- 一个函数读取 64 位十六进制密钥：不是普通文件或内容不对就报错；权限过宽就收紧为 0600 并继续。CLI 的 owner key、operator key，daemon 的 operator key 和 `HomePerson` 都用它。打开时不跟随符号链接，在同一个描述符上检查和收紧。`HomePerson` 把读不到当作“还没有这个人”，不抛错。
- 两处行为变化：权限过宽的 owner key 现在算本人；`operator.key` 是符号链接时拒绝。connector 自己的凭据文件不在本轮范围。
- CLI 错误码：`wrong_host`、`operator_key_missing`、`operator_key_invalid`、`owner_key_invalid`，都带可执行的 `next`，不含密钥内容。

## 8. 进行中收到新需求（#552、#553）

- 前台成员的说明加一条：正在做一个目标时收到无关的新需求，不紧急就记入项目自己的待办（自己不能写就派人写；连同 Thread 和 Order 编号），当前目标完成后再做。有报告工具的成员用 `resultPending: true` 回复，这样提问者看到的是“待汇报”而不是完成，做完再报告；没有的直接说明已排队、完成后请在本会话追问。
- 立刻打断只能由人做：前台成员一次处理一个 Order，正在运行时看不到新消息。需要立刻做时，由人 `cafe stop <当前 Thread>`，再提新需求。写进指南。
- #552 的原生条目和排期、#553 的受管生命周期不做，按“不采纳”记录，不算完成。
- 指南写 now/next/backlog 与临时预览角色的做法。不做原生需求库。
- 用 pi 真跑验证规则是否被遵守；结果如实记录。

## 9. 验证

每项先有在旧代码上失败的测试。身份：真 `ps` 加子进程，覆盖命中、最近祖先优先、离线、非 loopback、查不到。最后跑全量测试、release 测试、真实 omp/pi 的一次提问。

## 10. 评审结论

独立评审提出 3 条阻断、9 条重要、5 条次要意见。全部采纳进上文，除一条：评审建议让子单如实写 `agent` 并放宽 `linkedParent`，本文改为保持原归属（§2），改动更小，复制和状态投影都不受影响。另外，评审没有实测的两点已补测：pi 1.x 的 shell 有 `PI_CODING_AGENT=true`，omp 19.4 同时有 `OMPCODE=1` 和 `CLAUDECODE=1`，两者的 shell 都是注册进程的后代。
