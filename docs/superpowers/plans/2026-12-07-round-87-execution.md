# Round 87 执行记录：#319 Phase 3（OrderCore）

设计：[Phase 3 设计](../specs/2026-12-07-cafe-order-core-phase3-design.md)（rev.1 经独立评审 4 CRITICAL，rev.2 经第二轮 8 条，rev.3 定稿）。
计划：[Phase 3 实施计划](2026-12-07-phase3-ordercore.md)。
前一轮：[Round 86 执行记录](2026-12-07-round-86-execution.md)。

## 用户拍板（2026-12-07）

改序：先 Phase 3（`OrderCore`）再收尾 Phase 2。理由由独立评审提出并经对码核实：`reduce` 只依赖本地 `seq`，与跨 Host 复制正交，且减量全在 Phase 3。本轮授权：做完本轮、local merge 到 `main`、push 一次。

## 已完成

### 0. 能力广播缺陷（独立小提交 `d8c766c`）

`ordered-replication-v1` 在 `FEATURES` 里且通过 `CURRENT_FEATURES` 过滤，于是每个 daemon 都在广播它；但 `thread/events-since` 没有 handler、没有拉取循环。任何读到该 flag 的对端会跳过 push 路径并收到 `unknown_method`。

修复：新增 `UNIMPLEMENTED_FEATURES`，把它从广播排除（wire 名保留，P2.2 落地时移出），`tests/protocol-auth.test.ts` 断言。**当前没有代码读这个 flag**，所以故障是前瞻性的；但广播本身是错的。

### 1. 控制臂：改前录制 `recover()` 的答案（`95c0822`）

`scripts/capture-order-recovery-answers.ts` 从**改前实现**录制 11 个对抗 journal 的恢复答案（needsHuman、replacement、非 target 的 decline、final reply 后 failure、final reply 缺 close、acked 后重启、multicast 不复装 grace、collect:all skip、clarification host 过滤、缺 routed、notice）。

- 录制在 `at = Date.now()` 的相对时钟上；`lastProgress`/`deadlineMs`/`hardDeadlineFromCreated` 都归一化为相对量，连续两次录制逐字节相同。
- 场景 Order ID 以 Thread ID 命名空间化，否则 `tracking` 按 orderId 为键会让后恢复的场景覆盖先前的。
- 文件是 `tests/fixtures/order-recovery-answers.json`；`tests/order-recovery-answers.test.ts` 重放它。**fixture 不重录**；改实现后三处「旧的恢复语义 vs 实时语义」的差异以 `INTENDED_CHANGES` 显式声明并带原因。

### 2. 纯 reducer（`5a5ebfe`）

`packages/daemon/src/domain/order-core.ts`：`reduceOrder(state, input, ctx) → { state, effects }`。

- 输入四类：`event`（持久或 live-only 的 envelope）、`timer`（ack/heartbeat/deadline/grace 到期）、`command`（dispatch-start/dispatch-verified/fail-target/ensure-target/cancel/finish）、`resume`。
- 效果：`emit`/`close`/`dispatch`/`probe`/`arm-ack`/`arm-heartbeat`/`retry-ack`/`clear`。纯函数：无 Store、无 Peer、无时钟、无计时器；时间从 `ctx.now`/`env.at` 来。
- `armDeadline` 的算术整体搬进 reducer（notice/broadcast 从 `createdAt`，显式 `deadlineMs` 绝对，unicast idle 从 `lastProgressAt`，hard cap），live 与 replay 不可能再对不上。
- 23 个单测逐条覆盖 §5.3 的行为清单。

### 3. 实时与重放接线（`ca2eb42`）

**实时**：`track()`、`targetFailed()`、`finishGrace()`、`finishOnDeadline()`、`maybeClose()`、`close()` 删除。每个事件/计时器/命令都走 `orderInput()`：reducer 决策 → shell 执行效果（emit/dispatch/probe/lease/close）→ `syncOrderTimers` 只按 `state.deadlineAt`/`state.graceAt` 的移动重装或清除计时器。

- 7 处同步失败（断线、unknown agent、无 Host 绑定、assignment payload 不可用、目标变化、preflight 变化）改送 `fail-target`。
- `dispatch` 先送 `dispatch-start`（reducer 负责 pending 与「已过期即 deadline」），assignment 可用后送 `dispatch-verified`（reducer 产出 `arm-ack`）。
- clarification 的 ack 超时由 reducer 产出 `retry-ack`，保留 #208 的「重派不失败」。
- 创建路径用 `initialOrderState` + 路由结果种入 state（含私有 variants），再发 `order.routed`；替换路径由 `order.replaced` 自带 decision。
- `cancel`、级联取消、needsHuman/无目标两个创建出口都走 reducer 的终态命令。

**重放**：`recover()` 用 `initialOrderState` 建初值，把 journal **fold** 过同一个 reducer（fold 期不执行 dispatch/emit），送一次 `resume`（仍 acked 才注入 now，仍实时语义），再由 `finalizeReplay` 补日志缺的终态：needsHuman → done；无 decision（replacement 自带 decision）→ failed + restart reason；已结算 → close。`armFromState` 只重装 pending 的 ack、acked 的 heartbeat 和 replacement 未投递重试，**不重装 grace**；`acceptAgentFinal` 与历史 `recordOutcome` 保留在 shell。

### 4. `newThreadMeta` 工厂（`2f38d22`）

`domain/thread-state.ts` 新增 `newThreadMeta(env, file, summarize)`；`updateMeta` 删除内联创建字面量，改为调用它。行为不变。

## 验证

- 全量：**293 文件 / 1,832 通过 / 2 跳过**，零失败（本轮新增 2 个测试文件：`order-core.test.ts` 23 例、`order-recovery-answers.test.ts` 12 例）。
- `typecheck` 干净；`routing:eval` 67/67；Web check + build 通过；`node scripts/authority-drill.ts` **11/11**。
- process 组（`cli.test.ts` 的 #120 一例）在并发跑全量时超时一次，隔离运行通过——与 Round 86 记录的既有资源竞争现象一致，不是本轮引入。最终分支上再跑全量（含最后的计时器句柄清理）为 293 文件 / 1,832 通过 / 2 跳过。

## 账本（实测）

统计口径与 handoff 一致（`packages/*/src` 的 TS/TSX；`git ls-tree`）：

| 指标 | 本轮起点（841040f） | 现在 | Δ |
| --- | ---: | ---: | ---: |
| 产品行 | 42,885 | 43,247 | **+362** |
| 测试行 | 36,693 | 36,998 | +305 |
| `daemon.ts` | 9,021 | 8,956 | **−65** |
| `domain/order-core.ts` | — | 396 | +396 |
| `domain/thread-state.ts` | 156 | 192 | +36 |

**如实说明：本轮是净增，不是净减。** 增量是 reducer 的显式类型、输入/效果分类与 23 条单测；`daemon.ts` 只减 65 行，因为被删的 210 行状态机被 396 行的 reducer 与执行器重写了。这一片买的是**一份实现**与**可证明的重放等价**，不是行数。减量要在后续删掉旧语义（P2.3 的 pending 推断、Phase 4 客户端收敛）时兑现。

## 生产 home

已重启本机 Root（`cafe daemon stop/start`，新代码）：`/api/health` ok，14 Thread / 77 事件，`exportLagSeq 0`、`importSkipped 0`、`importConflicts 0`、`quarantined 0`、`replicationLag` 空，`recoveredOpenOrders 0`；`cafe doctor` 无失败（1 条既有 warning）。本阶段无 schema/协议变化，无需迁移窗口。

## 刻意的取舍

- **ThreadMeta 不并入 reducer。** 它是持久化投影（跨 turn、写 SQLite），`OrderState` 是内存投递状态；合并会造一个 god-object。本轮只抽创建工厂。
- **重放取实时语义。** 旧 `recover()` 与 `track()` 有 5 处真实分叉；控制臂把差异显式列出（declined 非 target、failed-after-replied、clarification host 过滤、关闭后不再留 deadline 计时器）。
- **P2.2 仍未做。** 能力广播已撤下；`P2.2` 计划保持不变，下一轮入口。

## 下一轮入口

1. **P2.2 游标复制**：三个缺口（新 origin 发现、在线实时触发、child→Root 方向）按计划实现，并同时把 `ordered-replication-v1` 从 `UNIMPLEMENTED_FEATURES` 移回。
2. **P2.3**：`stagePendingEvent` 包进 `BEGIN IMMEDIATE`；`pending_events` 的触发改游标。
3. **Phase 4 客户端收敛**（CLI/MCP/Pi/Connector/Web 的等待/取消/重试/结果渲染）。
4. **性能臂**：`getOrderAssignment` 实测已平坦（1k→50k 事件 0.037→0.064 ms，索引命中），不再是热点；`channelStats` 全表 group-by 与启动六趟扫描仍是候选，须先钉负载矩阵。