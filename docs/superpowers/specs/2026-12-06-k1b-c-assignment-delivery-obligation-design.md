# K1b C 第一片：assignment 绑定的持久发送义务

**状态：第一片已实现并通过隔离验收；整体仍未过门。** 已交付：fixture 门控的义务表、`order/relay-durable`、接收端按 assignmentId 原子入队与首次调度、满额前阻断、replacement 先预留后追加。未交付：Root 入站先预留、真实三 Host 断线/丢 ACK/重启矩阵、Root 部分扇出。 承接 [C 的可靠补齐设计](2026-12-05-k1b-host-reconciliation-design.md) 与 [独立审查门](2026-12-05-k1b-prerequisite-proof-design.md#独立审查后的-bd-实施门)。本片只覆盖**已提交 assignment 的精确收件人**，并在**隔离能力门控**下交付；生产默认路径不变，不声明产品能力。JSONL 仍是事件权威。

## 第一版被审查否掉的地方（修订依据）

1. **门槛被降低。** 第一版写「传输前写入义务」，而原设计要求「第一个可能提交的 JSONL 字节之前」。本版按原门槛：义务属于**提交 assignment 的命令**，不是传输动作。
2. **接缝错误。** 不存在 `bindChild`；实际是 `onChildDaemon`、`bindUplinkHandlers`、双向 `bindLink`。也没有通用重连钩子；直连是按需拨号，只等重连会搁置义务。
3. **漏掉 strict 路径。** `deliver()` 对 strict assignment 提前分流到 `deliverStrict`，Root 收件在 `performStrictTransfer` 内直接调用；三条 `assignmentRelay` 请求都绕过拟议接点。
4. **提交后无义务的窗口有三处。** 普通 assignment 先追加、发布、再 `deliver`；替换在 `order.replaced` 内提交 assignment；Root 先 `recordRelayProof` 再出站。三处都能在崩溃或满额时留下「已提交但无可恢复发送义务」，且 `thread/event` 可能已出站。
5. **重复证明仍可触发执行。** 事件去重不保证 `deliverLocal` 只执行一次；`recordEvent` 不返回追加结果，`pending_events` 只是入站暂存。
6. **能力门与满额语义。** 生产 feature 超出隔离证明；满额必须在**提交前**阻断新义务，而不是投递时。
7. **strict 缺能力必须 fail-closed**，旧 `notify` 只适用于 `relayMode === "compat"`。

## 本片范围（收窄后的诚实版本）

**只交付隔离证明**：一个 fixture 门控的持久义务 + 应用级应答通道，用真实三 Host 证明「已提交 assignment 的精确收件人」在断线、丢 ACK、重启、满额下不丢帧。生产默认路径、`PROTOCOL_VERSION`、真实创建/续单**均不启用**。

本片**不**解决：通用 Root 扇出、`thread/event` 通知的可靠补齐、跨 Host 事务、首次创建时目标尚未确定的义务。它们各自是后续切片。

## 合同

1. **义务归属提交命令。** 只对 `relayMode === "strict"` 的已提交 assignment 建立义务（strict 路径已绑定精确 `targetHostId`、`assignmentId`、owner）。普通 `order.assigned` 与 replacement 的 assignment 在同一命令内提交；义务记录必须在**调用现有 append 之前**写入本地 Store，且记录绑定：认证发送来源、目标 Host、`assignmentId`、`orderId`、`threadId`、creation 与 assignment 原 `eventId`、数据代际、授权范围。
   - replacement 需把 `emitEvent` 拆成「构造一次 envelope → 持久预留该帧的全部远端义务 → 追加」。不能先追加再补义务。
   - Root 入站（`assignmentRelay` / `orderRelay` 的 `recordRelayProof`）也要在**首次可能追加前**预留下游义务，不能先写 journal 再建义务。
2. **fixture 门控。** `RunOptions.deliveryFixture`/`DaemonOptions.deliveryFixture` 开启时，Daemon 才广播保留 feature `host-delivery-v1` 并注册新 RPC。生产不开启；未开启时行为与当前完全一致。
3. **应用级应答。** 新 RPC `order/relay-durable` 在完成 `recordRelayProof`（校验、写入、依赖重放）后返回 `{ applied: string[] }`（creation 与 assignment 的原 eventId）。`deferred` 保留义务；其他错误保留义务并记诊断，绝不视为已送达。接收端仍先做身份与 assignment 校验，降权或不全时不返回 `applied`。
4. **终点交接按 assignmentId 原子幂等。** 接收端在 `deliverLocal` 之前持久写入收件/入队记录（唯一键 `assignment_id`）。首次写入者才调度执行；重复投递只返回相同的 `applied`。重启时续跑未完成交接，并沿用 strict Agent 收据去重。禁止「先标记已入队、再调度执行」的顺序——那会在中间崩溃时造成零次执行。
5. **按原 ID 重试，有界。** 义务表按条数与字节设上限；满额时**新义务在提交前阻断**（调用方得到明确错误），既有义务、同 ID 重试与控制帧仍可推进。重放按稳定顺序，不重新路由、不生成新 ID。
6. **重启与重连。** 义务持久化后从 Store 恢复。清空条件：收到 `applied`、或目标明确拒绝、或原 Order 已关闭且重放不需要副作用。重放触发点：`recover()` 之后一次、Root 侧子 Host **完成 `registry/sync` 之后**（`host/ready` 早于子端设置 uplink，不能在那里下发）、子端 `dialRoot` 握手完成、直连 `link()` 成功。不依赖单一重连钩子。fixture 的有界扫描必须能主动发起离线直连，而不只是等待重连。
7. **Root 对账分开。** Root 先持久写入自己的接收事实（journal），再为下游建立独立义务；两者都可恢复才向来源返回 `applied`。部分扇出不得整体应答成功。
8. **strict 缺能力 fail-closed。** 目标不支持 `host-delivery-v1` 时，strict 路径继续报 `unsupported_capability`，不退回旧 `notify`；旧 `notify` 只服务 `compat`。

## 实现接缝（经源码核对）

| 位置 | 改动 |
| --- | --- |
| `packages/protocol/src/version.ts` | 新增 `RESERVED_DELIVERY_FEATURES = ["host-delivery-v1"]`，不进入 `CURRENT_FEATURES`。 |
| `packages/protocol/src/index.ts` | `Methods.orderRelayDurable = "order/relay-durable"`；应答 `{ applied: string[] }`。 |
| `packages/daemon/src/store.ts` | 表 `outbound_deliveries`（`obligation_id` 主键；`target_host_id`、`order_id`、`thread_id`、`assignment_id`、`event_ids_json`、`payload_json`、`generation`、`created_at`、`attempts`、`last_error`），索引 `(target_host_id, created_at)`；增删、按目标取、计数、最老年龄。 |
| `packages/daemon/src/daemon.ts` | `deliveryFixture` 选项与 feature 广播；`commitAssignment`/`emitEvent(order.replaced)` 的 strict 分支在 append 前写义务；`deliverStrict`/`performStrictTransfer` 的远端分支改用 `request(orderRelayDurable)`；`bindLink`、`onChildDaemon`、`bindUplinkHandlers` 注册同一 handler；`flushOutboundDeliveries()` 挂到 `recover()` 后、`host/ready`、`dialRoot` 成功、`link()` 成功，并有一个 fixture-only 的有界扫描。 |
| 启动 | `runDaemon` 在 `recover()` 之后调用一次 flush；不阻塞监听。 |

**不做：** 不把 `thread/event` 改成请求；不新增通用 outbox API；不动 `order/relay` 兼容方法；不做跨 Host 事务；不启用生产 feature。

## 验收（负对照按审查意见重做）

1. **三 Host plaintext**：在**同一 relay 写边界**注入接收端 handler 首次 `deferred`（不是阻断 `order.closed`）；发送端义务保留且无 `applied`；释放后按原 event ID 补齐恰好一次。负对照：关闭 fixture 新门，同一夹具仍出现缺口——断言的是**旧 `assignmentRelay` 路径**缺少可恢复义务，而不是只关一个开关。
2. **TLS 链路**：同一用例经 Root 中继到 enrolled TLS 子 Host 通过（strict 只在 TLS 生效；plaintext 不跑 strict relay）。proof 仍来自证书绑定身份。
3. **发送端重启**：义务写入后、确认前 `SIGKILL`；**先确认接收端缺该帧**，再重启并在补齐后只得到一条记录；原 ID 不变，执行计数为 1。
4. **接收端重启**：接收端写前中断，重启后重放补齐一次。
5. **满额**：义务表达上限时**新提交被阻断**（可诊断），既有义务仍可重试成功，其他 Thread 不受影响。
6. **已关单**：已关闭 Order 的义务重放不追加事件、不重跑副作用；断言执行计数而非仅日志 ID。
7. **错误身份**：错误目标 Host 或错误来源的连接不能推进或冒领义务。
8. **追加后、义务转为可发送前**：在此窗口中断，重启后义务仍在且重放只执行一次（与 #3 区分的点：journal 已有帧、发送端尚无 `applied`）。
9. **Root 部分扇出**：Root 只对部分下游建立义务时，来源不得收到整体 `applied`；已建立部分可恢复。

报告读字节、义务条数、重试次数和最老义务年龄；不冻结性能预算，不做生产 p99 声明。

## 已实现与已验证的范围（第一片）

- `deliveryFixture` 打开时：`outbound_deliveries` 表、`host-delivery-v1`（仅 TLS 网络）、`order/relay-durable`。关闭时表不存在、feature 不广播、handler 未注册（`tests/durable-delivery.test.ts`）。
- 普通 strict assignment 在 append 前写义务；replacement 先构造一次 envelope、预留全部远端义务、再追加。
- 接收端按 `assignmentId` 插入收件行，只有首次插入才调度；重复投递返回同一 `applied`，实际交付计数仍为 1（变异测试证明去掉该判断会变红）。
- 义务表满额时在 append 前失败该目标，零交付、表大小不变。
- **未证明**：发送端 `SIGKILL` 后重放一次、接收端重启、Root 入站先预留、Root 部分扇出、TLS 与明文三 Host 全矩阵。以上仍是过门条件。

## 停止条件

- 若 strict 之外的真实入口无法在首个 JSONL 字节前冻结合法义务，该入口不接入，留给扇出切片。
- 若接收端只能用宽松整文件重扫判断「已应用」，先拆精确接收进度切片。
- 若 fixture 下仍发现非协作写者能篡改义务或 journal，停止，先处理写者互斥边界。