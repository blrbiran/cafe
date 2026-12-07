# Phase 3 设计：OrderCore —— 一份状态转移，实时与重放共用

日期：2026-12-07。状态：设计稿（待独立评审）。
父设计：[v5 总纲](2026-12-07-cafe-architecture-master-plan-v5-design.md) §4.1。
上一轮：[Round 86 执行记录](../../plans/2026-12-07-round-86-execution.md)。

## 0. 为什么这轮先做 Phase 3

上一轮用户拍板 A→B（先 Phase 2 复制，再 Phase 3）。独立评审批评时提出反对意见：`reduce` 只依赖本地 `seq`，与跨 Host 复制正交，而减量全在 Phase 3。用户 2026-12-07 本轮改序，采纳评审意见。

**改序的技术理由（逐条对码核实）：**

| 事实 | 位置 | 含义 |
| --- | --- | --- |
| `track()` 66 行，`switch (ev.type)` | `daemon.ts:5504` | 实时状态机 |
| `recover()` 内联 per-target 循环 | `daemon.ts:6887-6895` | 重放状态机，同一个 `switch` 的简化版 |
| `updateMeta()` | `daemon.ts:6699` | ThreadMeta 投影，第三份 |
| `applyThreadState()` 156 行 | `domain/thread-state.ts` | 第四份，`updateMeta` 调它 |

同一个语义（"这条事件让这个 Order 的哪个 target 进入什么状态"）有**两份投递状态机**（`track` / `recover` 内联）和**两份 Thread 投影**（`updateMeta` / `applyThreadState`）。前者靠测试维持一致，后者已经在 `domain/` 里。

两份投递状态机今天已经分叉：`order.delivered` 在 `track()` 里没有分支（实时路径由 `dispatch` 直接置 `pending`），在 `recover()` 里要处理；`order.acked` 在两处的守卫写法不同但必须同步演进。新增一个事件类型要改两处 `switch`，而编译器不会提示漏了第二处。

## 1. 目标与非目标

**目标。**

1. 一个纯函数 `reduceOrder(state, input, ctx) → { state, effects }`，实时路径与重启重放共用。`input` 包括两种：持久事件（`ThreadEnvelope`）与计时器触发（ack 超时、heartbeat 丢失、deadline、grace）。
2. `effects` 是声明式的：`emit`（追加一条新事件）、`dispatch`（向某个 target 发货）、`arm`/`clear`（计时器）、`probe`（liveness 探测）。实时路径全部执行；重放路径只执行幂等的那几类，并由 `finalizeReplay` 产出"崩溃中断、日志里缺的终态事件"。
3. `daemon.ts` 不再持有投递状态机：`track()`、`targetFailed()`、`finishGrace()`、`finishOnDeadline()`、`recover()` 的 per-target 循环全部删除，改为一处 fold。

**非目标（明确不做，理由写在 §6）。**

- 不把 `ThreadMeta` 投影合并进同一个 reducer。它回答的是另一个问题（"这个 Thread 长什么样"），生命周期与投递状态不同（持久化 vs 内存）。本轮只把两块投影的**创建**收敛到一处工厂，并删掉 `updateMeta` 里与 `applyThreadState` 重复的字段重置。
- 不改产品行为、事件类型、协议、授权、UI。
- 不做 Phase 2 游标复制（另案，P2.2 计划仍在）。

## 2. 状态形状

```ts
// domain/order-core.ts — 纯数据，可序列化，不含计时器句柄与 Peer。
export type TargetPhase = "pending" | "acked" | "done" | "failed";

export interface OrderState {
  order: Order;
  decision?: RoutingDecision;
  /** 每个 target 的投递阶段。recover 今天重建的就是这张表。 */
  targets: Map<string, TargetPhase>;
  /** 单播回退队列（路由给出的 candidates，按序）。 */
  candidates: string[];
  /** 是否收到过任一 final reply。 */
  replied: boolean;
  status: "open" | "done" | "failed" | "cancelled";
  /** #181：最近一次 ack/heartbeat/reply 的时间。deadline 从这里量。 */
  lastProgressAt?: number;
  /** #181：绝对上限。 */
  hardDeadlineAt?: number;
  /** 已计算出的 idle/hard 截止时刻。 */
  deadlineAt?: number;
  /** 多播首答后的 grace 截止时刻；到时把静默 target 标 skipped。 */
  graceAt?: number;
}
```

**不在 reducer 里**：`assignments`（持久证据，由 Store 提供，reducer 只接收 `assignmentIdOf(agentId)` 的只读投影）、`customerPeer`、`uncertainAssignments`、`creation`、计时器句柄。它们留在 shell（原 `Tracking` 的剩余字段）。

## 3. 输入与上下文

```ts
export type OrderInput =
  | { kind: "event"; env: ThreadEnvelope }
  | { kind: "timer"; timer: "ack" | "heartbeat" | "deadline" | "grace"; agentId?: string; now: number };

export interface OrderContext {
  /** 该 target 当前持久 assignment 的 id；reducer 不读 Store。 */
  assignmentIdOf(agentId: string): string | undefined;
  /** 该 Host 是不是本地（只对本地 owner 跟踪）。 */
  ownOrder: boolean;
  timing: {
    ackTimeoutMs: number;
    heartbeatMisses: number;
    heartbeatIntervalMs: number;
    deadlineIdleMs: number;
    broadcastDeadlineMs: number;
    deadlineHardMs?: number;
  };
  now: number;
}
```

## 4. 效果

```ts
export type OrderEffect =
  | { kind: "emit"; event: ThreadEventBody }              // order.failed / order.declined(skipped) / order.closed
  | { kind: "dispatch"; agentId: string }                 // 单播回退：向下一候选发货
  | { kind: "arm"; timer: "ack" | "heartbeat"; agentId: string }
  | { kind: "arm-deadline"; at: number }
  | { kind: "arm-grace"; at: number }
  | { kind: "clear"; agentId: string }
  | { kind: "probe"; agentId: string };                   // no-ack 时的 liveness 探测（#276）
```

`close` 不再是一个特殊效果：reducer 把 `status` 置为终态并产出 `emit(order.closed)`。`noteChildClosed`（#194）留在 shell 的 `emit` 执行器里，因为它要读父 Thread 的 journal——它是 I/O，不是状态转移。

**执行器分类。** 实时路径：全部执行。重放路径：丢弃 fold 期间产出的所有 `emit`（那些事件要么已在日志里，要么是"应当已经发生"的历史），执行 `arm`/`clear` 只在 fold 结束后按最终状态重装一次；`dispatch` 不在重放中执行——恢复后由既有 `resumeReplacementDispatch` / `armAck` 语义接管（见 §5.3）。

## 5. 三处接线

### 5.1 实时：`track()` 删除

`publishRecordedEvent` 末尾的 `this.track(env)` 改为：

```ts
const { state, effects } = reduceOrder(t.state, { kind: "event", env }, this.orderContext());
t.state = state;
this.runOrderEffects(t, effects);   // 唯一执行器
```

`runOrderEffects` 是今天 `armAck`/`armHeartbeat`/`armDeadline`/`clearTimer`/`targetFailed` 的合并版：它只做 I/O（setTimeout、send、emitEvent、probe），不再做状态判断。任何"该不该"都在 reducer 里。

计时器回调改为向 reducer 发 `timer` 输入，再跑效果：

```ts
setTimeout(() => this.orderTick(t, "ack", agentId), ackTimeoutMs);
```

### 5.2 重放：`recover()` 的 per-target 循环删除

```ts
let state = initialOrderState(order, decisionFromJournal, assignmentIds);
for (const env of events) state = reduceOrder(state, { kind: "event", env }, ctx).state;
const minted = finalizeReplay(state, ctx);   // 只产出日志里缺的终态：close / failed-before-routing
t.state = state;
this.runOrderEffects(t, [...minted, ...armFromState(state)]);
```

`recover()` 里 6885-6917 的三段（targets 重建、lastProgressAt 回填、deadline 重算）全部由 reducer 与 `armFromState` 取代。**重启视为一次 progress**（#181 的既有决定）由 `finalizeReplay` 注入一次 `lastProgressAt = now`，保持今天的行为。

### 5.3 行为保持清单（每条都要有测试）

| 行为 | 今天的位置 | 由谁保持 |
| --- | --- | --- |
| acked 只从 pending 升级 | `track` acked 分支 | reducer |
| heartbeat 只从 acked 续租，且算 progress | `track` heartbeat | reducer |
| final reply → target done + replied + grace（非 collect:all） | `track` replied | reducer |
| 非 final reply 续 heartbeat | `track` replied else | reducer |
| declined 只从 pending/acked；单播回退下一候选 | `track` declined | reducer（产 `dispatch`） |
| dispatch-failed 只匹配当前 assignment | `track` dispatch-failed | reducer（经 `assignmentIdOf`） |
| failed 置 target failed（不再 emit） | `track` failed | reducer |
| deadline：idle 窗口 + hard cap；`collect:all` 记 skipped declines | `finishOnDeadline` | reducer（timer input） |
| grace 到期把静默 target 标 skipped，不记账 | `finishGrace` | reducer（timer input） |
| no-ack 时先 probe 再失败（非 busy target） | `armAck` 回调 | reducer（probe effect） |
| notice 仍有 deadline | `armDeadline` | reducer |
| 崩溃后缺 close → 补写 | `recover` maybeClose | `finalizeReplay` |
| 路由未完成 → `order.failed` | `recover` routed 缺失分支 | `finalizeReplay` |
| 重启给 acked target 一个新 idle 窗口 | `recover` lastProgressAt=now | `finalizeReplay` |

## 6. 为什么不合并 ThreadMeta

`ThreadMeta` 是**持久化投影**：跨 turn、写 SQLite、给列表/搜索/UI 读。`OrderState` 是**内存投递状态**：单 Order、重启可重建、驱动计时器与发货。两者词汇表也不同（`replied`/`declined`/`skipped`/`overridden` vs `done`/`failed`）。

把它们并成一个 reducer 会制造一个新的 god-object，正好违反 v4 总纲"由相同故障轨迹证明可删分支，不以一个大 reducer 取代协调"。本轮只做两件安全的事：

1. 抽 `newThreadMeta(order, env)` 工厂，删掉 `updateMeta` 里与 `applyThreadState` 重复的初始字段（`summary`、`summaryTurn`、`orderId`、`orderHost`、`turns`、`status` 被 `applyThreadState` 再设一遍）。
2. 把 `applyThreadState` 保持为 ThreadMeta 转移的唯一实现（它已经是）。

## 7. 硬门禁

1. **实时与重放等价（新增控制臂）。** `tests/order-core-equivalence.test.ts`：一组对抗轨迹（取消、替换、迟到事件、乱序、重启、丢 ACK、grace、deadline、collect:all、clarification）分别走 (a) 逐事件 `reduceOrder` 与 (b) 写到 journal 后 `recover()` 的 fold，断言最终 `OrderState` 相等、终态事件序列相等。这是本阶段的承重测试。
2. **既有行为不回归。** `deadline-progress`、`routing-grace`、`unicast-deadline`、`notice-close`、`settlement`、`until-closed`、`intake-recovery`、`order-recovery-readiness`、`followup-recovery`、`e2e` 全部原样通过，不改期望值。
3. **确定性。** reducer 单测不依赖墙钟：所有时间从 `ctx.now` 与 `env.at` 来；计时器用注入的假计时器。
4. **删净影子状态。** `daemon.ts` 不再有 `track()`、`targetFailed()`、`finishGrace()`、`finishOnDeadline()`，`Tracking` 里的 `targets`/`candidates`/`replied`/`status`/`lastProgressAt`/`hardDeadlineAt`/`deadlineAt`/`grace` 移入 `state`。行数账本如实记录（预期净增约 20-40 行：显式类型与效果分类的成本；减量不来自这一片）。

## 8. 风险

| 风险 | 处置 |
| --- | --- |
| reducer 与既有测试的时序语义有细微差别 | 等价控制臂 + 既有生命周期套件原样通过；每改一处跑一次 |
| 计时器回调重入（timer 输入产生 emit，emit 又触发 track） | 执行器串行：`runOrderEffects` 在一个 `while (queue.length)` 循环里消费，reducer 对终态输入幂等（`status !== "open"` 直接返回空效果） |
| `dispatch` 的异步失败（preflight）回灌 | 失败回灌为 `order.dispatch-failed` 事件（既有路径），reducer 只处理该事件 |
| 重放误发历史事件 | 重放丢弃 fold 期 `emit`；终态事件只由 `finalizeReplay` 按最终状态产出，且 `emitEvent` 对已存在 close 幂等 |

## 9. 验收

- 全量 `npm test`、`typecheck`、`routing:eval`、Web check + build、`authority-drill` 全绿。
- 新增等价控制臂通过；`daemon.ts` 行数与 `Tracking` 字段账本记录在 handoff。
- 生产 home 不做迁移、不重启（本阶段无 schema/协议变化）。

## 10. 附：同轮修掉的能力广播缺陷

`ordered-replication-v1` 在 `FEATURES` 里且未被 `CURRENT_FEATURES` 过滤，但 `threadEventsSince` 没有 handler、没有拉取循环。任何读到该 feature 的对端会跳过 push 路径并收到 `unknown_method`。P2.2 落地前，把它从 `CURRENT_FEATURES` 排除（保留 wire 名，同 `RESERVED_ASSIGNMENT_FEATURES` 的写法），并加断言测试。这是独立的一小笔 commit，不属于 Phase 3。
