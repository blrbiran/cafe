# 重启后的恢复投递：按路由就绪触发，不再靠 ack 计时轮询（#319，Round 102）

- 状态：**rev.3**（rev.1 评审 2C/5I/6M、rev.2 复评 2C/2I/4M，全部采纳，处置见 §8、§9）
- 范围：只改 daemon 内部（`daemon.ts`、`orders/shell.ts`、`domain/order-core.ts`），不改协议、不改 schema。
- 用户决定（Round 102）：投递是 reducer 的状态，重投由事件触发；不做「只把 30 秒改成 0」。

## 1. 现状（main @ Round 101，对码）

重启后 `recover()`（daemon.ts ~6402）用 reducer 折叠日志，然后 `armFromState(t)`（`orders/shell.ts:190`）给每个 `pending` 目标布置 ack 计时。投递相关有三条各自实现的路径：

- P1 替换 Order：`needsDispatch`（有 assignment 且无 `order.delivered`）→ `resumeReplacementDispatch`（daemon.ts:4975）**先等 30 s** 再 `dispatch`，收件人不可达则每 30 s 轮询，直到 deadline。
- P2 升级回答：ack 到期 → reducer `retry-ack` → `retryClarificationAck`（daemon.ts:5056）**先等 30 s** 再重投，不可达则每 30 s 重布 ack，直到 deadline。
- P3 其它 `pending` 目标：只 `armAck`，30 s 后 `no ack` 失败——即使**从未送出**（崩溃在 routed 之后、assigned/deliver 之前）。

问题：用户可感知的 30 s 空等；离线收件人的 Order 每 30 s 空转一次；P3 把能投递成功的 Order 判失败、原因也错；同一条规则三处实现。

## 2. 模型：`sent` 是 reducer 状态

`OrderState` 增加 `sent: ReadonlySet<agentId>`（内存，不持久；由折叠重建）：

- 进入 `sent`：
  - 事件 `order.delivered`，且 `ev.assignmentId === ctx.assignmentIdOf(agentId)`（无 assignment 的旧形态：事件也无 `assignmentId` 时接受）。**不按 host 过滤**——assignment 已绑定目标 Host，这修掉了「重启后注册表为空、远端回传的 delivered 看不见」（rev.1 评审 I2a）。
  - 命令 `dispatch-verified`（live 下本进程已把 Order 交给路由；它本来就布 ack 租约）。
- 离开 `sent`：目标被重新 `dispatch-start`（新一次尝试，例如 fallback 换人时是另一个 agentId，不受影响；同一 agentId 的重投会在送出后再次进入）。
- 恢复折叠里只有 `order.delivered` 能进 `sent`；`dispatch-verified` 不入日志。所以「远端已收到但 delivered 尚未复制回来」的目标恢复后是 unsent，会被重投——由 §3 R5 在接收侧去重。durable 本地 Agent 的 delivered 只在 `order/receive` 时写，恢复后同样可能重投——durable 客户端按 assignmentId 去重（`client.ts:650` `queue.isClaimed`/`dispatchedAssignments`），无害。

`armFromState` 改为返回 `{ dispatch, ack, heartbeat }`：`pending ∧ ¬sent` → dispatch（有 fallback 候选时同时进 ack，见 R4）；`pending ∧ sent` → ack；`acked` → heartbeat。不再查 SQL，不再区分 `order.replaced`。

## 3. 规则

R1. **恢复只收集，不投递。** `recover()` 的折叠循环里，`armFromState` 对 `dispatch` 组的目标只登记到等待表（R3），不调用 `dispatch`、不布 ack 租约。`ack`/`heartbeat` 组照旧布置。

R2. **恢复完成后统一唤醒。** `finishOrderRecovery()`（index.ts:395，`recover()` 与待定事件重放之后）调用 `wakeAll()`：对等待表中路由就绪的条目 dispatch。此时只有**本地**收件人可能就绪（启动早期注册的 Agent）；远端收件人的路由判断依赖注册表缓存和存档的直连 URL，可能是陈旧的（rev.1 C2），所以 `wakeAll` 在「本 Host 尚未收到 Root 快照、也未判定 Root 不可达」之前**只唤醒本地条目**。

R3. **等待表**（daemon 持有，`Map<agentId, Set<Tracking>>`；shell 不感知注册表，rev.1 M5）。唤醒源只有两个：
  a. 注册表 `delta` 中任一**非 offline** 记录（任何 upsert，含接管重连时记录保持在线的情况，rev.1 M1）——只唤醒该 agentId 的集合。Root 快照 `applySnapshot` 对每条记录都发 delta（registry.ts:43-49），所以远端收件人在拿到新鲜数据后才被唤醒。注册表缓存加载（daemon.ts:814）也走 `applySnapshot` 并发 delta，但发生在构造期，等待表为空，无副作用。
  b. `remoteRoutesFresh` 由 false 变 true——唤醒整张表中的远端条目。该标志：初值 `this.isRoot`（Root 的注册表没有缓存，远端记录只来自子 Host 的实时 `registry/sync`）；子 Host 在 `Methods.registrySnapshot` 处理器（daemon.ts ~6996）、`rootFailed()`（~6809）以及 `connectRoot` 不连 Root 的提前返回（无候选、TLS 未入网，~6786-6793）处置 true。`wakeAll` 的远端部分只在该标志为 true 时执行；触发 a 总是新鲜的（子 Host 的远端 delta 只来自 Root，版本缺口触发重同步而不是 emit）。
  - 唤醒一律 `setImmediate` 执行（rev.1 C1）：本地注册触发的 delta 发生在 `agent/register` 的处理栈里；必须等注册应答写出后再发 `order/deliver`，否则新启动的 durable 客户端还没有 `record`，会把 Order 当非 durable 处理，ack 被拒。
  - 唤醒一个条目：Order 仍 open、目标仍 `pending ∧ ¬sent`、路由就绪 → `dispatch`；否则留在表里（不就绪）或丢弃（其它情况）。每个条目 try/catch，迭代快照（rev.1 M2）。
  - 清理：Order 关闭时（`finishTracking`）删除其所有条目；其它过期条目在唤醒时惰性丢弃（rev.1 M6）。
  - 等待表不布任何周期计时器。上限是 Order 自己的 deadline（unicast 有 idle deadline，broadcast 有 broadcastDeadline，均始终存在）。

R4. **ack 租约只属于 sent 目标。** 租约只由 `dispatch-verified`（同时进入 `sent`）和恢复时的 `sent` 组布置，所以 reducer 的 ack 计时不需要新分支：普通目标 `probe` + `no ack` 失败（不变）；升级回答 `retry-ack`。
  - `retry-ack`（daemon 侧，原 `retryClarificationAck`）：路由就绪 → 重投（客户端 `clarificationDeliveries` 去重并补 ack，client.ts:385-388）；不就绪 → 登记等待表，**不再每 30 s 重布 ack**。
  - `retry-ack` 是 reducer 迁移：先把目标移出 `sent`，再发 `retry-ack` 效果（rev.2 复评 C1：已送出的升级回答在收件人重启前未 ack，若仍留在 `sent`，唤醒会把它丢掉）。
  - **有 fallback 候选的未送出目标**（普通 unicast，`state.candidates` 非空，非升级回答）：恢复时除登记等待表外，再布**一次**ack 租约作为重连窗口；到期时若仍 `¬sent`，reducer 以「recipient unavailable after restart」失败该目标，触发既有 fallback（rev.2 复评 I4：否则要等 2 h idle deadline 才换人）。这是一次性计时，不是轮询；没有候选时不布，因为失败只会让整单失败。
  - **替换 Order 与升级回答对齐**：二者的路由都是显式的、`candidates: []`（daemon.ts:3902），失败等于整单失败，所以未送出时等到 deadline 或路由出现（rev.1 I4：保持原「等到 deadline」语义）。普通 Order 未送出的目标同样等待——与原 P3 相比是修正：P3 把从未送出的目标判 `no ack` 是错的。
    - reducer 的 ack 计时对 `pending ∧ ¬sent` 目标：有候选 → 上述失败；否则无操作（继续等待）。对 `sent` 目标行为不变。

R5. **接收侧去重**（rev.1 I3）：`deliverLocal` 在 notify 前查本 Host 日志：`facts.deliveryEvidence({ orderId, agentId, assignmentId })` 已存在、目标非 durable、Order 不是升级回答 → 不再 notify。durable 由客户端队列去重；升级回答依赖客户端的补 ack 行为，豁免。该查询只在恢复引起的重投路径上命中（live 首投时日志里不存在该 assignment 的 delivered），对热路径是一次主键前缀点查。

R6. **`dispatch` 在无 assignment 时提交新 assignment**，只限日志中**没有**该目标任何 assignment 的情况（rev.1 M4）：恢复折叠时记录被跳过的 assignment 目标（含 `order.created`/`order.routed`/`order.replaced` 内携带的，`eventAssignments`，daemon.ts ~6445-6448；rev.2 复评 M8），这些目标以「canonical assignment is unavailable」失败，不再铸第二个。

R6b. **静默返回要回到等待**（rev.2 复评 M6）：`pullAndDeliver` 在附件下载后发现 peer 已断开（daemon.ts ~4920）时，目标移出 `sent` 并登记等待表；否则它 `sent ∧ pending` 且无租约，只能等 deadline。

R7. **删除**：`resumeReplacementDispatch` 及 `ShellDeps.resumeReplacementDispatch`/`needsDispatch`；`retryClarificationAck` 的 30 s 重布；`Tracking.uncertainAssignments`（从未被赋值，rev.1 M3）及其两处守卫。

## 4. 不变量与测试

- I1 重启后本地在线收件人的 unsent 目标：收件人**重新注册后** < 1 s 收到（从注册完成计时，rev.1 I5）。用例：`followup-recovery`「delivers a committed replacement after a restart before dispatch」与 `escalate`「recovers a journaled answer…」改回默认 `FAST`（不再需要 `SHORT`）。
- I2 Root 模式下**新进程的 durable 客户端**（带 resumeStore）注册后收到恢复的 Order：队列里有该行，ack 被接受，Order 完成（rev.1 C1）。
- I3 崩溃在 routed 之后、assigned 之前：恢复后投递并完成，不以 `no ack` 失败。
- I4 Root + 子 Host 一起重启，收件人在子 Host：Root 快照之前不 dispatch；快照到达后投递完成，无 `order.failed`（rev.1 C2）。
- I5 恢复时有待定事件（staged ack/delivered）：不重复投递（rev.1 I1）。
- I6 Root 拥有、`order.delivered` 来自另一 Host、注册表为空：恢复后视为 sent，不重投（rev.1 I2a）。
- I7 接收侧：同一 assignment 已有 delivered，再收到 relay 不再 notify 非 durable Agent（rev.1 I3）。
- I8 等待期间取消或到 deadline：不 dispatch，等待表条目被删除。
- I9 等待中的 Order 不产生周期计时器：断言 `t.timers` 为空、等待表有条目（不 spy 全局 `setTimeout`）。
- I10 镜像 Order（他 Host 拥有）从不进等待表。
- I11 已送出的升级回答，收件人在 ack 前重启，重新注册后答案被重投并完成（rev.2 复评 C1）。
- I12 Root 重启时子 Host 在 `finishOrderRecovery` 之前完成 `registry/sync`：远端收件人仍被投递（rev.2 复评 C2）。
- I13 unicast 有候选、收件人重启后不回来：重连窗口到期后换下一个候选完成（rev.2 复评 I4）。
- 保留：「fails a recovered order whose barista never comes back」（已 acked 目标走心跳租约，不受影响）。

## 5. 性能

- 恢复延迟：30 s → 注册往返后一次投递（ms 级）。
- 离线收件人：每目标从每 30 s 一次唤醒变为 0；唤醒成本 O(该 Agent 的等待数)，Root 失败时 O(等待表)。
- 恢复期间每目标少一次 `facts.delivery` SQL（`sent` 由折叠得到）。
- live 热路径：`dispatch-verified` 多一次 Set 插入；接收侧去重只在 relay 进入 `deliverLocal` 时一次点查。

## 6. 删除与新增（预计）

- 删：`resumeReplacementDispatch`、`needsDispatch`、`retryClarificationAck` 的轮询分支、`uncertainAssignments`。
- 增：`OrderState.sent`、`park` 效果、daemon 的等待表（约 40 行）、接收侧去重（约 5 行）。

## 7. 风险

- 普通 Order 的未送出目标从「30 s 后 no ack」变为「等到 deadline 或收件人回来」。这是修正（原结果是错误失败），但 unicast 默认 idle deadline 较长时，收件人永久消失的 Order 会更晚结束——与 live 下等待离线收件人一致。

## 8. rev.1 评审处置

- C1 唤醒早于注册应答 → R3 `setImmediate`；I2 测试。
- C2 陈旧注册表/URL 上判就绪 → R2 恢复期只唤醒本地；R3 去掉 `setRootOnline` 触发，改用 delta（含快照）+ `rootFailed`；I4 测试。
- I1 在待定事件重放前投递 → R1/R2 恢复完成后统一唤醒。
- I2 `wasDelivered` 不可靠 → §2 `sent` 折进 reducer、按 assignmentId 匹配、不按 host。
- I3 去重作用域 → R5 接收侧按日志去重，升级回答豁免。
- I4 §2 与 R1 矛盾、替换 Order 取舍 → R1 不为 unsent 布租约；R4 替换与升级回答对齐等待。
- I5 测试 → §4 I1–I10。
- M1 触发 (c) 死代码 → 删除；delta 取任何非 offline upsert。M2 → R3 try/catch 与快照。M3 → R7。M4 → R6。M5 → 表在 daemon。M6 → R3 惰性清理。

## 9. rev.2 复评处置（rev.3）

- C1 `retry-ack` 后的目标仍在 `sent` 被丢弃 → R4：`retry-ack` 先移出 `sent`；I11。
- C2 Root 无快照、不调 `rootFailed` → R3 b：`remoteRoutesFresh` 初值 `isRoot`；I12。
- I3 新鲜标志未定义、`connectRoot` 提前返回 → R3 b 列全置位点。
- I4 有候选的 unicast 等 2 h → R4 一次性重连窗口 + 「recipient unavailable after restart」；I13。
- M5 缓存加载会发 delta → R3 文字更正。M6 → R6b（`commitAssignment` 的提前返回均是「目标已不 pending / Order 已换」，丢弃正确）。M7 确认安全。M8 → R6。
- rev.3 复评：**0 CRITICAL / 0 IMPORTANT**，可实现。MINOR 1：重连窗口到期后 fallback 立即派给下一个候选，若它也尚未重新注册会以 "unknown agent" 继续顺延——与 live fallback 一致，不改；I13 用一个在线、一个不在线的候选覆盖。MINOR 2：同一 agentId 可能被唤醒两次，唤醒时重查 `pending ∧ ¬sent`（不做一次性移除）。
