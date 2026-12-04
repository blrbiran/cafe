# Cafe #321：真实 Order 存储切片

本文限定隔离环境的验证边界，不授权生产迁移，也不承诺候选实现的线上性能。目标是替换一条真实 Order 路径的持久化，不复制一套模拟状态机。候选 Root 仍用 Cafe 的真实 HTTP/RPC 入口、调度、授权、Agent 注册和 exact read；执行端使用确定性 fake runtime，不调用模型。

## 接线与边界

首个纵切片是单 Root、同 Host、显式 unicast。两张单分别跑成功和取消，加入同 Thread follow-up 以证明旧 ID 不取到新单。至少一个 Agent 走真实 durable intake 客户端和持久 dispatch claim，不以普通 ack 代替。远程 Root 中继、离线直连、附件/多目标/替换/授权迁移矩阵均在启用任何正式 authority 前补齐。开发接线不进入普通启动或发布包，运行命令只接受自行创建的隔离 home；禁止原地初始化现有 home。试验不受支持的操作在写入前显式拒绝，不能静默回退 JSONL。不要合并 `round-65-event-index`。

在 `Daemon.recordEvent` 一带分清验证、持久提交和发布三段。**不能把原函数直接包进事务**：它在 append 前就可能更新 `seen`、`ThreadMeta` 和搜索投影；`commitAssignment` 等上游路径也会先写私有资料。先用纯计算生成变更集，在事务中从当前持久状态重新验证，写完整事件和影响正确性的行；提交完成后才更新内存、返回成功或启动待发动作。提交失败不留下已经对外可见的 tracking、seen 或 timer 改动。沿用真实 Order ID、授权、租期和结果定义。禁止将磁盘提交包在异步 RPC/外部进程调用期间。

实验启动器只能自己创建私有 scratch 根目录及实验标记，忽略 `CAFE_HOME`、Root 地址和配置的外部来源，不接收现有 home 路径。只允许在同一次 harness 运行内重开自己创建的目录，以验证标记、实际路径及初始库身份约束重启路径；拒绝路径外跳、已有未知库或旧 `sessions/`，不回退。旧历史只能作为只读导入副本输入临时库，不得让候选 daemon 打开原 home。真实工作客户端用同一 scratch 内的独立 resume 文件。

## 记录与恢复

| 数据 | 必须保持的约束 |
| --- | --- |
| 事件 | 新库为每个提交分配数据库内单调序号，用于本地重放，不是全网时钟。旧数据的 `(Thread ID, 文件内行序)` 保序，跨 Thread 有引用则先满足依赖；无依赖用稳定 Thread ID 归并，保留原时间、事件 ID 和来源，不把旧时间戳当因果证据。 |
| 关键投影 | 精确索引 creation/assignment、delivery/receipt、cancel/close、最终结果证据。单 Host 持久且一致的索引才可以回答“没有”。新单和旧 exact ID 不依赖文件尾或 current Order。 |
| 命令重试 | 有身份作用域的幂等键保存请求指纹与已提交结果引用；相同重试不能产生第二个 Order 或第二次关闭，换请求拒绝。不得把进程内缓存当作证明。 |
| Owner / recipient 边界 | Owner 提交公开事实、必要私有 payload、状态变化及待发动作。Recipient 提交 inbox/receipt 与可见通知依据；记下实际 runtime hand-off 的状态仍是独立边界。不能声明 SQLite 事务与外部运行原子。 |
| 待发动作（outbox） | Owner 的一条待发记录及其状态是同一 assignment 的唯一**发送重试**来源；它替代旧 `recover()` 派单重发路径，不再另从 `order.assigned` 补一份同动作。仅连接写成功不等于应用收到；以持久接收证据推进，重试使用同一个 assignment ID。客户端既有 durable queue 是**本地 hand-off** 的来源，不是第二份 owner 重发队列；`markDispatched` 的持久 claim 继续由该队列记录。重试前验证时效、取消与 replaced，不能复活或重跑不确定已执行的单。 |
| 非事件事实 | 认证、授权、入站暂存、cursor、inbox、receipt、session、reclaim fence 和外部 dispatch claim 不从事件日记造出来。重建投影不覆写这些事实。 |

例：派单事务提交后 daemon 在第一次通知前中断；重启可以从待发记录找回同一个 assignment。若中断发生在 Agent 已接收但 sender 尚未记下确认，重试仍使用相同 ID。若 Agent 只有已 ACK 的队列项而没有持久 dispatch claim，接收方可恢复它；若有 dispatch claim，即使没有答案，也不能重跑外部工作。不确定状态明确表现为未完成或 unavailable，不得合成成功。

## 验收矩阵

- 调用真实 `POST /api/orders` 并传临时 `x-cafe-order-owner`，或让已注册 Agent 用 `CafeClient.ask`。用真实 Agent WS 和精确 RPC/HTTP 完成创建、派单、通知、ACK、交给 runtime、回复、关闭；和未改动的 JSONL 基线对照。另跑取消、下一单、旧 ID 查询和越权拒绝。对同一 caller principal 的幂等键在响应前注入崩溃，重启后原请求取同 ID，修改正文被拒绝。现有进程内 Map 无法通过此门。
- 子进程分别运行实际 daemon 和持久队列 Agent。每个场景由实际写入点报告 IPC 屏障；父进程有硬期限，确认屏障和 `SIGKILL` 退出信号后再用同一 scratch 重启。创建/派单事务未提交时读到全无，对应提交后未发布时读到全有；已通知未持久确认时允许同 ID 重试，但业务触发一次；已 ACK 未 claim 时 Agent 重启能领回；已 claim 时杀 Agent，再验证持久队列及零二次执行；已取消的单不复活，已关闭保留精确 ID 与结果。ACK/claim 用独立 runtime hand-off 和持久 resume 文件观察，不能由 daemon ACK 推断，不能以未达到屏障算 pass。这是进程中断，不是断电。
- 从停写时由 SQLite backup API 取得的一致性快照和同批 JSONL 临时副本导入。严格导入器校验逐行，报告文件、行号、字节位移和冲突 ID，不沿用静默跳过坏行的 `Store.readEvents`，不经 `appendEvent` 重读历史。按唯一索引验证全库 event ID，冲突、断尾、缺主体及不能确定可安全迁移的记录均阻断。核对历史 ID、原顺序/来源、遮罩后的视图、精确历史和未关闭工作。另备份并保留配置、`teams.json`、监督进程/名册状态、Agent resume 目录、密钥/TLS 和附件等非 SQL 事实；这些文件不会被投影重建。迁移源只读，重复/中断不改变选权威状态。
- 对照同样的真实工作负载、缓存条件和已验证的持久承诺，以 JSONL baseline 为参照，分别量正常模式与 FULL（无同等级旧臂时不报速度比）。拆开提交、外部执行、精确读与整单传输，用短单和长历史测斜率并记录 CPU/RSS/事件循环/字节。没有复现上述中断、导入验证和基准时，该切片保持开放；不以合成事务 proof 代替。

## 切换还欠什么

首稿独立审查允许先做基线阶段，不通过 #321 实现门。修订已记录审查发现；下一次审查需核对测试专用接线和事务接口（包括等待路由时持续时间与幂等请求生命周期）、每个挂起点的实际接收证据及恢复顺序。当前 daemon 在 listen 前修复中断取消，但普通 `recover()` 在 listen 后；不能让未恢复的 scope 收到命令或开始投递，后续计划明确入口就绪屏障。Strict Host relay 仍是 fixture 专用，并非这个同 Host 切片的成功依据。

异步 JSONL 导出不能成为读写权威；避免 retention/手工删除后被积压重新生成。暂不物理分片。跨 Host 复制需独立规格：每来源序号、经授权的流各自可确认的游标、缺依赖拒绝推进和旧进度离线对账。切换计划单独审且在各 Host 演习，包括停写、备份、核对、失败时恢复，以及生产改动的明确许可。
