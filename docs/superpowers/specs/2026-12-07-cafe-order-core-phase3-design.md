# Phase 3 设计：OrderCore —— 一份状态转移，实时与重放共用

日期：2026-12-07。状态：设计稿 rev.3（rev.1 经独立评审 4 CRITICAL；rev.2 经第二轮机审，8 条已修，见 §11）。
父设计：[v5 总纲](2026-12-07-cafe-architecture-master-plan-v5-design.md) §4.1。
上一轮：[Round 86 执行记录](../../plans/2026-12-07-round-86-execution.md)。

## 0. 为什么这轮先做 Phase 3

上一轮用户拍板 A→B（先 Phase 2 复制，再 Phase 3）。独立评审当时提出反对：`reduce` 只依赖本地 `seq`，与跨 Host 复制正交，而减量全在 Phase 3。用户 2026-12-07 本轮改序，采纳。

**改序的技术理由（逐条对码核实）：**

| 事实 | 位置 | 含义 |
| --- | --- | --- |
| `track()` 67 行，`switch (ev.type)` | `daemon.ts:5504` | 实时状态机 |
| `recover()` 内联 per-target 循环 | `daemon.ts:6887-6895` | 重放状态机 |
| `targetFailed`/`finishGrace`/`finishOnDeadline`/`maybeClose` | `daemon.ts:5488-5614` | 计时器驱动的转移，回调里再调 `targetFailed` |
| `armAck`/`armDeadline`/`armHeartbeat` | `daemon.ts:5412-5482` | 转移逻辑与 `setTimeout` 混在一起 |

同一个语义——"这条事件/这个计时器让哪个 target 进入什么状态"——有两份实现。而且**已经分叉**（评审核实）：

- `recover()` 把 `order.declined` 一律置 `done`（`6893`），实时只从 `pending`/`acked` 转（`5548-5550`）。
- `recover()` 把 `order.failed` 一律置 `failed`（`6894`），实时跳过已 `done`/`failed` 的（`5489-5491`）。
- `recover()` 的 final reply 不经过 `orderReplyView` 的 null 检查（`6890-6892`），实时经过。
- `recover()` 没有 `clarificationRecipient` 的 host/agent 过滤（`5508-5514`），实时有。
- `order.delivered` 只在 `recover()` 里有分支（`6888`），实时没有（`dispatch` 先置 pending，`4832`）。

新增一个事件类型要改两处 `switch`，编译器不会提示漏了第二处。

## 1. 目标与非目标

**目标。**

1. 一个纯函数 `reduceOrder(state, input, ctx) → { state, effects }`。`input` 四类：
   - `event`：持久或 live-only 的 `ThreadEnvelope`；
   - `timer`：`ack` / `heartbeat` / `deadline` / `grace` 到期；
   - `command`：`dispatch-start`、`dispatch-verified`、`fail-target`、`cancel`；
   - `resume`：重放开始时注入一次"重启视为一次 progress"的规则。
2. `effects` 是声明式的：`emit`、`dispatch`、`probe`、`clear`。实时路径全部执行；重放路径由 `finalizeReplay` 只产出日志里缺的终态事件。
3. `daemon.ts` 不再有投递状态机：`track()`、`targetFailed()`、`finishGrace()`、`finishOnDeadline()`、`maybeClose()` 删除；`recover()` 的 per-target 重建、`lastProgressAt` 回填、deadline 重算删除；`armDeadline` 不再计算、只按 `state.deadlineAt` 设超时。
4. **计时器判断进入 reducer，`setTimeout` 留在 shell。** 这条是 rev.2 的关键修正：今天的 `armAck`/`armDeadline` 同时做"该不该 arm"和"arm 多久"，两份逻辑混在一起；reducer 产出 `deadlineAt`/`graceAt`/`arm` 效果后，shell 只负责 `setTimeout` 与回调时把 `timer` 输入送回 reducer。

**非目标。**

- 不合并 `ThreadMeta` 投影（理由见 §6）。
- 不改产品行为、事件类型、协议、授权、UI。
- 不做 Phase 2 游标复制。

## 2. 状态形状

```ts
// domain/order-core.ts —— 纯数据，可序列化；不含计时器句柄、Peer、Store 句柄。
export type TargetPhase = "pending" | "acked" | "done" | "failed";

export interface OrderState {
  order: Order;
  decision?: RoutingDecision;
  targets: Map<string, TargetPhase>;
  /** 单播回退队列（路由 candidates，按序消费）。 */
  candidates: string[];
  replied: boolean;
  status: "open" | "done" | "failed" | "cancelled";
  /** #181：最近一次 ack/heartbeat/reply 的时间。 */
  lastProgressAt?: number;
  /** #181：绝对上限。 */
  hardDeadlineAt?: number;
  /** reducer 算出的 idle/hard 截止时刻。shell 只按它 setTimeout。 */
  deadlineAt?: number;
  /** 多播首答后的 grace 截止时刻。 */
  graceAt?: number;
}
```

**留在 shell（原 `Tracking` 的其余字段）**：`creation`、`assignments`、`uncertainAssignments`、`customerPeer`、计时器句柄。

**不进 reducer 的事实通过 `OrderContext` 注入**（reducer 不读 Store / Registry）：

```ts
export interface OrderContext {
  now: number;
  /** 该 target 当前持久 assignment 的 id；没有则 undefined。 */
  assignmentIdOf(agentId: string): string | undefined;
  /** 该 Host 是否是这条 Order 的 owner（reducer 只处理 owner 侧）。 */
  ownOrder: boolean;
  /** 该 target 当前的 host（registry 不可读时 undefined）。 */
  hostOf(agentId: string): string | undefined;
  timing: {
    ackTimeoutMs: number;
    heartbeatIntervalMs: number;
    /** 模块常量 HEARTBEAT_MISSES，不是配置。 */
    heartbeatMisses: number;
    unicastDeadlineMs: number;
    deadlineIdleMs?: number;
    broadcastDeadlineMs: number;
    deadlineHardMs?: number;
    graceMs: number;
    agentProbeMs: number;
  };
}
```

## 3. 输入

export type OrderInput =
  | { kind: "event"; env: ThreadEnvelope }
  | { kind: "timer"; timer: "ack" | "heartbeat" | "deadline" | "grace"; agentId?: string }
  | { kind: "command"; command: "dispatch-start" | "dispatch-verified" | "cancel"; agentId?: string; by?: string }
  | { kind: "command"; command: "fail-target"; agentId: string; reason: string; emit: boolean }
  | { kind: "command"; command: "ensure-target"; agentId: string }
  | { kind: "resume" };
```

`dispatch-start`：shell 在 `dispatch()` 开头送入（今天 `t.targets.set(agentId,"pending")`，`4832`）。
`dispatch-verified`：assignment 已持久可用、开始等 ack 时送入（今天 `armAck` 的 dispatch 后调用点）。产出 `arm-ack`。
`fail-target`：今天 7 处同步 `targetFailed` 调用全部改为这个输入（`1412` 断线、`4838`/`4843`/`4850`/`4857`/`4887`/`4891` dispatch 失败）。
`ensure-target`：`agentEvent` 给不在 targets 里的 agent 置 pending（`1811`）。
`cancel`：`cancel()` 与级联取消的终态（`5728`、`5798`）。`emit: false` 用于"事件已经记录、只需状态"的路径（`5567`）。

**实时创建不走事件输入（rev.3，闭合 N2）。** 创建路径用 `initialOrderState(order, { decision, targets, deadlineAt, hardDeadlineAt })` 建初值，然后 `order.routed` 事件把 decision/targets/deadline 写进 state；路由已过期时送入 `timer:deadline`。这与今天 `createOrderInner` 的两次直接写入等价，但只保留一条状态来源。

**`resume`** 只在重放时送一次，规则与今天 `recover()` 完全一致（评审 IMPORTANT #6）：若任一 target 仍为 `acked`，`lastProgressAt = ctx.now`；否则保留日志推出的值。不是无条件注入。注意实时 `track()` 不把 final reply 计为 progress（`6909-6910` 的重放会），rev.3 取实时语义，`resume` 也不因 reply 延长窗口。

## 4. 效果

```ts
export type OrderEffect =
  | { kind: "emit"; event: ThreadEventBody }   // order.failed / order.declined(skipped)
  | { kind: "close"; status: "done" | "failed" | "cancelled" }  // 唯一终态出口，见下
  | { kind: "dispatch"; agentId: string }      // 单播回退下一候选
  | { kind: "probe"; agentId: string }         // #276 no-ack 前探测（busy 只抑制探测）
  | { kind: "arm-ack"; agentId: string }       // assignment 已验证、开始等 ack
  | { kind: "arm-heartbeat"; agentId: string } // ack/heartbeat 后续租
  | { kind: "retry-ack"; agentId: string }     // clarification 的 ack 超时：重派而非失败
  | { kind: "clear"; agentId?: string };       // 目标终态清计时器；无 agentId 清全部
```

- **`close` 是唯一终态出口（rev.3，闭合机审 N1）。** reducer 把 `state.status` 置为终态并产出 `close`；shell 的 `closeOrder(t, status)` 负责 `finishTracking`（清计时器、60 s 后删 `tracking`）、emit `order.closed`、`linkedOpen` 与 `noteChildClosed`。重放时 fold 丢弃 `close` 与 `emit`，`finalizeReplay` 只在日志缺 close 时补发一次 `close`。这样"结算发生在 reducer 里"与"终态清理只在 shell 里"不再矛盾：状态归 reducer，副作用归 shell。
- **deadline/grace 不进 effects（rev.3，闭合 N6）。** reducer 只算 `state.deadlineAt`/`state.graceAt`；shell 每次 `orderInput` 返回后调 `syncOrderTimers(t)`：与已装计时器的时刻不同才重装/清除。`armAck`/`armHeartbeat` 由 reducer 的显式效果触发，触发点因此从 shell 挪进转移（ack 后、dispatch 验证后、非 final reply 后）。
- **clarification 的 ack 超时是 `retry-ack`（rev.3，闭合 N5）。** 今天 `armAck` 对 clarification 目标从不失败，只重派/重装；把它建模成 `probe`+失败会回归 #208 的重试。
- **grace 不在重放中重装**（评审 IMPORTANT #7）。`finalizeReplay` 不产出 arm；`recover()` 今天也不重装。
- 终态清理与跨 Thread 事实留在 shell，因为它们是 I/O，不是 Order 状态转移。

## 5. 接线

### 5.1 实时

`publishRecordedEvent` 末尾的 `this.track(env)` 改为：

```ts
this.orderInput(t, { kind: "event", env });
```

`orderInput` 是唯一入口：

```ts
private orderInput(t: Tracking, input: OrderInput): void {
  const { state, effects } = reduceOrder(t.state, input, this.orderContext(t));
  t.state = state;
  this.runOrderEffects(t, effects);
}
```

`runOrderEffects`：`emit` → `emitEvent`（内部事件带 `skipTrack`，与今天一致）；`dispatch` → 既有 `dispatch`；`probe` → 既有 liveness probe；`clear` → `clearTimeout`。**`dispatch` 仍是 shell 方法，但它不再直接改 `targets`**：改走 `orderInput(t, {kind:"command", command:"dispatch-start", agentId})`，再按今天的顺序 commit/deliver；失败路径改送 `fail-target`。

计时器回调：

```ts
t.timers.set(agentId, setTimeout(() => this.orderInput(t, { kind: "timer", timer: "ack", agentId }), this.timing.ackTimeoutMs));
```

### 5.2 重放

```ts
let state = initialOrderState(order, journalDecision, assignmentIds);  // 只建初值，不跑事件
for (const env of orderEvents) state = reduceOrder(state, { kind: "event", env }, ctx).state;
state = reduceOrder(state, { kind: "resume" }, ctx).state;
const minted = finalizeReplay(state, ctx);   // 日志里缺的终态：needsHuman→done / 路由缺失→failed / 已结算→close
t.state = state;
this.runOrderEffects(t, minted);             // 只执行 emit 与 clear
this.armFromState(t);                        // 按最终 state 重装 ack/heartbeat/deadline；不装 grace
```

`finalizeReplay` 的三个终态（rev.1 只写了两个，评审 CRITICAL #1）：

1. `order.needsHuman` → `status = "done"` + `close(done)`。**不能交给 `settledStatus`**：clarification 的 `targets` 为空、`replied` 为 false，会算出 `failed`。
2. 没有 decision（日志里既无 `order.routed`，也没有 replacement 自带的 `created.decision`，也没有 clarification 路由）且非 needsHuman → `emit(order.failed{"daemon restarted before routing finished"})` + `close(failed)`。**不能按"有没有 routed 事件"判断**（rev.3，闭合 N4）：replacement 没有 routed 事件，`recover()` 从 `created.decision` 合成（`6867-6871`）。
3. 其余：`settledStatus(kind, targets, replied)` 有值且 `status === "open"` → `close` 该状态。shell 在 `closeOrder` 前查 `facts.close(file, orderId)`：日志已有 close 就只做终态清理，不再追加（`order.closed` 本身对已 close 幂等，`6344-6346`）。

**replacement 恢复（评审 CRITICAL #2）不是 reducer 的事**：今天 `recover()` 在 pending 且 `created.type === "order.replaced"` 且 `assignments.has(id)` 且 `!wasDelivered(...)` 时调 `resumeReplacementDispatch`（`6897-6900`），它是个带重试的计时器。这段保留在 shell 的 `armFromState` 里：`armFromState(t)` 对 pending 目标先做 replacement 判断，再做普通 `armAck`。rstate 需要 `initialOrderState` 记住 `createdType`，或在 `Tracking` 上保留一个 `replacement: boolean`。选后者：它本来就在 `Tracking` 里（`created.type` 可推），不动 reducer 形状。

`initialOrderState` **不 fold `order.created`**：它直接用创建事件与 routed 事件建初值（与今天 `recover()` 6866-6884 等价）。因此 `reduceOrder` 对 `order.created`/`order.replaced` 不需要转移分支——但为幂等起见，遇到时返回空效果。

### 5.3 行为保持清单

| 行为 | 今天的位置 | 由谁保持 |
| --- | --- | --- |
| acked 只从 pending 升级 | `track` acked | reducer |
| heartbeat 只从 acked 续租、算 progress | `track` heartbeat | reducer |
| final reply → done + replied + grace（非 collect:all）；非 final 续租 | `track` replied | reducer |
| declined 只从 pending/acked；单播回退 | `track` declined | reducer（`dispatch` 效果） |
| dispatch-failed 只匹配当前 assignment | `track` dispatch-failed | reducer（经 `assignmentIdOf`） |
| failed 终态化 target（emit=false 路径） | `track` failed | reducer |
| deadline：idle + hard；notice 也受 deadline；`collect:all` 记 skipped | `finishOnDeadline` | reducer（timer） |
| grace 到期标 skipped、不记账 | `finishGrace` | reducer（timer） |
| no-ack 先 probe（busy 只抑制 probe，不抑制失败） | `armAck` 回调 | reducer（`probe` 效果 + `fail-target`） |
| clarified Order 的 ack/reply 只认 recipient host/agent | `track` 开头过滤 | reducer |
| 断线失败非 durable-acked 目标 | `onPeerClosed` | shell 送 `fail-target` |
| dispatch 同步失败 7 处 | `dispatch`/`commitAssignment` | shell 送 `fail-target` |
| 崩溃缺 close → 补写 | `recover` maybeClose | `finalizeReplay` |
| 路由未完成 → failed | `recover` 缺失 routed | `finalizeReplay` |
| needsHuman → done | `recover` 6874 | `finalizeReplay` |
| 重启给仍 acked 的目标一个新 idle 窗口 | `recover` 6912 | `resume` 输入 |
| replacement 未投递重试 | `resumeReplacementDispatch` | shell 的 `armFromState` |
| grace 不在重启重装 | `recover` 无 grace | `finalizeReplay` 不产出 |

## 6. 为什么不合并 ThreadMeta

`ThreadMeta` 是持久化投影（跨 turn、写 SQLite、给列表/搜索/UI 读），`OrderState` 是内存投递状态（单 Order、重启可重建、驱动计时器与发货），词汇表也不同。合并会造一个新的 god-object，违反 v4 总纲"不以一个大 reducer 取代协调"。本轮只抽 `newThreadMeta(order, env)` 工厂，删掉 `updateMeta` 里被 `applyThreadState` 再设一遍的初始字段（`summary`/`summaryTurn`/`orderId`/`orderHost`/`turns`/`status`）。

## 7. 硬门禁

1. **冻结恢复答案表（承重控制臂，rev.2 重设计）。** 在删旧实现**之前**，用 `scripts/capture-order-recovery-answers.ts` 从当前 `recover()` 录一组对抗 journal 的结果（needsHuman、replaced、declined-after-done、failed-after-done、final reply、acked+idle、grace-eligible、collect:all、clarification host filter、缺失 routed、已 closed）。归一化墙钟（`deadlineAt - createdAt`、`lastProgressAt - createdAt`）后写入 `tests/fixtures/order-recovery-answers.json`，由 `tests/order-recovery-answers.test.ts` 重放。**改实现后不得重录 fixture**；差异是行为变更，必须单独说明。
2. **既有生命周期套件原样通过**：`deadline-progress`、`routing-grace`、`unicast-deadline`、`notice-close`、`settlement`、`until-closed`、`intake-recovery`、`order-recovery-readiness`、`followup-recovery`、`e2e`，不改期望值。
3. **reducer 单测确定性**：所有时间来自 `ctx.now` 与 `env.at`；计时器不参与单测（输入是显式 `timer`）。
4. **删净影子状态**：`daemon.ts` 不再有 `track`/`targetFailed`/`finishGrace`/`finishOnDeadline`/`maybeClose`；`Tracking` 的 `targets`/`candidates`/`replied`/`status`/`lastProgressAt`/`hardDeadlineAt`/`deadlineAt`/`grace` 移入 `state`。
5. **行数账本如实**：实测产品 **+362**、测试 **+305**、`daemon.ts` **−65**（reducer 396 行重写了被删的 210 行状态机，另加 23 条单测）。本阶段买的是单一实现与可证明的重放等价，不是减量；减量由 P2.3/Phase 4 兑现。

## 8. 风险

| 风险 | 处置 |
| --- | --- |
| reducer 与既有行为的细微差别 | 冻结恢复答案表（改前录制）+ 既有套件原样通过 |
| 重放与实时对 live-only 事件（heartbeat）不可能逐字段相等 | 门禁不比较 `lastProgressAt` 这类 live-only 字段；恢复答案表的归一化只含可从日志重建的事实 |
| 计时器重入（timer→emit→track） | `runOrderEffects` 串行消费；reducer 对终态输入返回空效果；内部 emit 保留 `skipTrack` |
| `dispatch` 同步失败被吞 | 7 处全部改送 `fail-target` 输入，逐条对照原调用点 |
| 重放误发历史事件 | fold 期丢弃 `emit`；终态只由 `finalizeReplay` 按最终状态产出；close 幂等 |
| 旧实现的 recover 与实时光语义不同 | 统一取**实时语义**；恢复答案表记录差异点，测试固定新语义 |

## 9. 验收

- 全量 `npm test`、`typecheck`、`routing:eval`、Web check + build、`authority-drill` 全绿。
- 恢复答案表通过且 fixture 未重录；reducer 单测覆盖 §5.3 每一行。
- `daemon.ts` 行数与 `Tracking` 字段账本记录进 handoff。
- 无 schema/协议变化，不碰生产 home。

## 10. 附：能力广播缺陷（已在本分支修掉，`d8c766c`）

`ordered-replication-v1` 通过 `CURRENT_FEATURES` 广播，但 `thread/events-since` 没有 handler。已加入 `UNIMPLEMENTED_FEATURES` 并从广播排除，`tests/protocol-auth.test.ts` 断言。**当前没有代码读这个 flag**，所以故障是前瞻性的（对端实现了拉取才会踩），但广播本身是错的。

## 11. 独立评审记录（2026-12-07，rev.1 → rev.2）

评审者：独立子代理（ecc:architect），逐条对码。rev.1 被判定"方向成立，但重放契约不成立"。

| 发现 | 严重度 | 处理 |
| --- | --- | --- |
| `finalizeReplay` 漏了 `needsHuman` 终态；`settledStatus` 会把它算成 failed | CRITICAL | 已改：§5.2 三个终态分支，needsHuman 显式 done |
| replacement 恢复路径无对应 effect/context；照 rev.1 实现会把已提交 replacement 目标当普通 pending，ack 超时后误判 no-ack | CRITICAL | 已改：`resumeReplacementDispatch` 保留在 shell 的 `armFromState` |
| 等价控制臂不可证明：heartbeat 是 live-only，fold journal 得不到 `lastProgressAt`；两臂都调 reducer 则是同义反复 | CRITICAL | 已改：控制臂换成"改前录制、改后重放"的恢复答案表（§7.1） |
| `dispatch` 不是纯 I/O：同步失败 7 处、直接改 targets、同步调 `finishOnDeadline`/`targetFailed` | CRITICAL | 已改：新增 `command` 输入（dispatch-start/verified/fail-target/cancel），dispatch 失败回灌 reducer |
| timing 缺 `unicastDeadlineMs`/`graceMs`/`agentProbeMs`；`heartbeatMisses` 是发明 | IMPORTANT | 已改：§2 补全，`heartbeatMisses` 注明是模块常量 |
| "重启视为 progress"不是无条件规则：只有仍有 acked 目标时才注入 | IMPORTANT | 已改：`resume` 输入按今天的条件 |
| grace 重放未定义，且重装会导致停机后立即跳过静默目标 | IMPORTANT | 已改：明确不重装 |
| `recover()` 与实时语义有 5 处不同（declined/failed 无条件、缺 null 检查、缺 clarification 过滤） | IMPORTANT | 已改：统一取实时语义，恢复答案表固定差异 |
| 效果清单缺终态清理、`linkedOpen`、`noteChildClosed`、`acceptAgentFinal`、历史 `recordOutcome` | IMPORTANT | 已改：终态清理留 shell；`acceptAgentFinal`/历史 `recordOutcome` 保留在 `recover()` 的 shell 段 |
| 重入只在计时器上设防 | IMPORTANT | 已改：§8 行 3 |
| probe 措辞会被误读为"busy 则不失败" | IMPORTANT | 已改：§5.3 明写"busy 只抑制 probe，不抑制失败" |
| `initialOrderState` 未定义；fold 会二次处理 created/replaced | IMPORTANT | 已改：§5.2 明写不 fold 创建事件 |
| 删 ~210 行、净增预期 +20-40 不可信 | MINOR | 已改：§7.5 改为 +70~+150 |
| §0 的 `order.delivered` 分叉例子只是表象 | MINOR | 已改：§0 列出 5 处真实语义分叉 |
| §10 措辞（当前无人读该 flag） | MINOR | 已改：§10 明说是前瞻性故障 |

### 11.1 第二轮机审（rev.2 → rev.3）

第二轮只审「rev.1 的发现是否真的闭合」。结论：CRITICAL 1/2/4 闭合，CRITICAL 3 仍开放（控制臂缺「旧答案 vs 新语义」的显式声明），另有 8 条新发现：

| 发现 | 严重度 | 处理 |
| --- | --- | --- |
| N1 结算职责矛盾：fold 若按实时语义把 `status` 置终态，`finalizeReplay` 的「`status === "open"` 才补 close」就永远不触发；若把结算留给 shell，状态又跑出 reducer | CRITICAL | 已改：reducer 产出 `close` 效果（唯一终态出口）；重放丢弃 fold 期效果，`finalizeReplay` 对**任何**已终态状态重发一次 `close`，shell 的 `closeOrder` 一次性执行清理与 emit（日志已有 close 时 append 被幂等跳过） |
| N2 实时创建不是输入：`Tracking` 字面量直接写 decision/targets/deadline，`order.created` 在 tracking 存在之前发出 | IMPORTANT | 已改：创建用 `initialOrderState` + 路由结果种入（含私有 variants），`order.routed` 事件在 reducer 里只作为重放来源 |
| N3 输入并集仍缺：`agentEvent:1811`、路由已过期、`dispatch` 内同步 `finishOnDeadline`、替换时 `finishTracking(previous)`、级联取消 | IMPORTANT | 已改：`ensure-target`、`timer:deadline`、`dispatch-start` 内判过期、cancel 命令；替换的旧 tracking 清理保留在 shell（不是本 Order 的转移） |
| N4 `finalizeReplay` 的「无 routed 事件」会误杀 replacement（它从 `created.decision` 合成路由） | IMPORTANT | 已改：按 `state.decision` 是否存在判断 |
| N5 clarification 的 ack 超时不可表达：它从不失败，只重派/重装 | IMPORTANT | 已改：`retry-ack` 效果专用于 clarification |
| N6 §4 声称 reducer 产出 `arm` 效果，但效果并集没有 arm；arming 触发点未定义 | IMPORTANT | 已改：显式 `arm-ack`/`arm-heartbeat` 效果；deadline/grace 由 `syncOrderTimers` 按 state 重装 |
| N7 `dispatch-verified` 的调用点数量写错（armAck 有 9 处） | MINOR | 已改：只把「assignment 已验证」的 3 处算作该命令；其余 arming 保留在 shell/replay |
| N8 §7.1 的「declined-after-done」在两臂都是 no-op；真正的分叉是 declined-after-failed/未知 target | MINOR | 已改：控制臂场景改为 `declined-not-a-target`，差异显式声明 |
| 行数净增预期 +70~150 仍偏低 | MINOR | 已按实测改为 +362 |

### 11.2 控制臂的最终形态

fixture 从改前实现录制；测试用 `APPLY_LIVE_SEMANTICS` 与 `INTENDED_CHANGES` 把三处「旧恢复语义 → 实时语义」的差异逐字段声明（declined 非 target、failed-after-replied、clarification host 过滤，以及已结算 Order 不再保留 deadline 计时器）。任何未声明的差异都失败；fixture 不重录。
