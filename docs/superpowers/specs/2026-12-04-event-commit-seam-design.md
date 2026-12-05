# Cafe #321 Task 1：真实 Order 基线与提交边界

状态：初稿独立审查要求修订。本版先交付可复跑的 JSONL 基线并审清边界。候选后端不进入普通启动、CLI 或发布包，不迁移数据。[总规格](../../specs/2026-12-04-order-storage-slice.md)与[候选计划](../plans/2026-12-04-order-authority-candidate.md)保留目标门禁。

## 基线

临时单 Root、真实 HTTP 和注册的 WS Agent、真实 `managedAgentResumeStore()`，业务仍走产品路径，runtime 为本地确定性函数。通过个别 Order 的日志事件核对真实创建、派单、持久接收、ACK 和关闭；从重新打开的 Agent 队列分别读出未领取、已领取；用独立的执行回执证明实际进入 runtime。关闭 daemon 和 Agent 并在同一 scratch 重开，核对身份、旧 ID 的精确读和越权拒绝。包含成功、同 Thread 不同正文的 follow-up、取消且没有执行。检查已领取但未执行不能当作成功；不借假时钟或 ACK 推断进程中断语义。无真实模型、生产 home 或个人配置。

## 当前边界：记录而非改写行为

| 位置 | 当前副作用和约束 |
| --- | --- |
| `createOrder` / `createOrderInner` | `caller_principals` 可能在校验其他参数前写入；幂等 Map 持有 routing promise，失败删除、重启不保留。附件提交、owner KV、`knownOrders`、订阅发生在创建提交前；跟踪对象、路由状态、计时器和 variants 分布于创建及派单两个边界。路由跨 `await`，不能跨事务。 |
| `commitAssignment` | ACK 计时器先设，私有投递数据先写，之后才记 assignment；追加抛错后会回读支持原 assignment。如果 JSONL 已写，不得凭异常激活另一份 assignment。 |
| `recordEvent` | 验证可拒绝；停机、重复、关闭后非例外事件可略过；缺依赖须暂存；心跳只实时应用。`noteHostSeen`、部分 `seen`、原地 meta、搜索索引和附件行可能先于 JSONL；`order.created/assigned/replaced` 的 `seen` 在追加后。替换先追加后结束旧 tracking。 |
| `cancel` / `close` | 取消、关闭不是同一事务，级联还包含若干入口动作；关闭前会结束 tracking。已有专门的中断取消修复，不能将它推广为任意 Order 恢复保证。 |

本轮可提取窄的**事件发布/实时副作用**方法，使顺序显式，但不向这条旧混合写路径许诺原子性。不要在未审查读取/投影契约前把 `recordEvent()` 套进事务，也不要为了验证目标失败语义而改生产 JSONL 默认行为。可用 scratch 单点注入，记录明确的未追加和已追加但后续失败两种现状；不能以 FTS 或 `seen` 证明日志存在，已追加的验证直接检查完整日志行。历史恢复与发布包保持默认旧路径。

## 候选接缝必须满足的条件（后续实现）

- 准备从显式事实读入，输出 `skip`、`stage-dependency`、`live-only` 或 `persist`，不改共享 meta、不 `mkdir`、不打开事务。真正拒绝与普通略过分离，`emitEvent` 不得将未提交的信封交给派单。候选提交中重新验证持久事实；命令级的去重、私有投递数据、取消/关闭、关键投影和 outbox 属于对应原子事务。搜索等可追赶的投影不承担业务授权。
- 分开记录未提交失败、已有持久事实但派生投影失败、提交成功但尚未发布。只有第一种可像完全没写那样重试；后两种按相同已提交 ID 恢复。旧库只能以严格读法核对追加与断尾；`recover()` 按已有元数据行枚举，不能保证恢复任意“日志已写、投影未写”的首单与普通续单。
- 提交失败不进入候选的发布、计时器或追踪。必须先从上游迁移创建/派单/关单先写副作用才能许诺**命令级**不变量；仅抽出 `recordEvent` 函数不足以成立。候选的提交失败及其负对照，留到能激活真实候选提交边界时验收。
- exact 查询不传 `ThreadMeta.file` 穿过应用层；旧 locator 留在 JSONL 适配层，不能用当前 Order 的内容填旧 ID。只有候选与基线共用可执行场景且明确区分活动权威，才能对比。

## Round 69 的最小准备边界

`recordEvent()` 先验证来源、识别暂存依赖和读出现有持久证据。将其后的关闭例外、已失败 target 的略过、心跳仅实时处理抽成纯决策。输入为 envelope、精确 close、认证重放与跟踪状态快照。输出区分 `skip`、`live-only` 和 `persist`。缺依赖继续在前一段暂存，暂存不等于提交。原有时钟、关闭和跟踪读取顺序，异常、复制及通知顺序保持。这个切片只收拢决策，不把 `emitEvent` 返回值变成提交结果，也不在旧路上更改 `seen`、附件和投影先写的边界。close 拒绝先于之后的 tracking 快照，仍用同一 tracking 对象做发布后的 final acceptance。`live-only` 仅表示跳过 journal 和随 append 的投影，仍可能更新活动 meta、`seen` 和租期。`persist` 表示可以进入旧写入路径；无 meta 的旧分支仍可能不追加。

| 命令 | 未来提交前准备 | 未来提交后消费 |
| --- | --- | --- |
| 创建与 follow-up | 校验已验证 principal、上一轮与当前 scope；准备附件引用、owner 绑定、命令指纹、creation 和待路由状态。当前实现已写 principal、owner KV、附件和已知单缓存，还可能订阅 peer。 | 安装 tracking、连接订阅并按同一 Order 路由。异步路由后重检当前轮次与时效，route/私有正文/assignment/outbox 共同提交。 |
| 派单与替换 | 用原 ID 验证 assignment 和前序，准备私有投递资料。当前 assignment 的 ACK timer 和私有资料可先于 append，replacement 的异步 preflight 可在已有 owner KV 后执行。 | 建计时器、发布及投递；旧 JSONL 读回证实同 ID 已追加时，保留它，候选以事务结果为准。 |
| 取消与关闭 | 读取身份、当前 Order、取消证据与子单归属；独立记录进程会话以判断取消后恢复。当前 cancel 与 close 分开追加，`close()` 在追加前结束 tracking。 | 提交同一 Order 的取消、关闭和待发失效后，再取消计时器、通知并处理级联。级联的每个 descendant 仍须独立验证归属和提交，不能把它和外部 abort 变成跨 Host 原子操作。 |

Round 69 用纯决策表覆盖关闭例外和 heartbeat，真实 JSONL trace 继续观察 append 前/后失败、实际领取、取消和旧 ID 读。候选提交准备仍需形成包含关键投影及命令写入的变更集，不能将此处的事件决策误认为完整命令接缝。
