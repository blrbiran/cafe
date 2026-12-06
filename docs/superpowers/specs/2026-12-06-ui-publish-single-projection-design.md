# #319：一次发布只做一次 UI 投影

目标：一次 Thread 事件发布对所有浏览器 UI 连接只计算一次派生视图（`withClarificationState`），不再随连接数重复读 journal。只改 `publishRecordedEvent` 的 UI 分支；不改授权、可见范围、journal、协议方法、其他消费端（Agent 订阅者、Host 中继、直连、SSE）。

## 现状与代价（已核对源码）

`packages/daemon/src/daemon.ts:6482` 在 `for (const ui of this.uis)` 循环体内调用 `this.withClarificationState(meta)`。该函数在澄清单上会走：

- `answeredClarification(meta)` → `store.findLastEvent(meta.file, …)`（读该 Thread 的 journal）；
- `parentCancelled(parent)` → `closingEvent(parent.threadId, parent.orderId)`（可能读父 Thread journal）；
- `mirrorOf(meta)` → `marks()`（KV 读）与 `dropMarks`（可能 KV 写）。

同一份 `meta` 在同一时刻对所有 UI 连接产生完全相同的派生结果，N 个标签页就付 N 次相同的读。这是随「连接数 × 事件速率」增长的浪费，与历史长度无关，但在长澄清单上每次读本身已不小。

## 方案

只在已有 UI 连接且有 `meta` 时，在 UI 循环之前计算一次 `const uiMeta = this.uis.size && meta ? this.withClarificationState(meta) : undefined`，循环内只 `ui.notify(Methods.threadEvent, { env, ...(uiMeta ? { meta: uiMeta } : {}) })`。

- 循环内不再有任何派生计算或持久读写。所有 UI 收到的是同一个对象引用；`Peer.notify` 对每个连接独立同步 `JSON.stringify`，不存在共享可变状态问题。派生和通知必须留在现有 UI 分支位置（subscribers 之后、emit("thread")/track 之前），不得提前、延后或异步化——无澄清且无镜像时 `withClarificationState` 返回的就是活跃 metas 对象本身，后续同步阶段会原地改它。
- `mirrorOf` 的副作用（关闭单的 mark 清理）从「每个 UI 一次」变为「每次发布至多一次」；清理是幂等删除，语义不变。**零 UI 连接时零派生、零读取、零清理**——与现状的空循环一致，不得因 hoist 给无浏览器的 headless daemon 增加每事件一次 journal 读。
- 不引入缓存、不跨发布复用：每次发布仍重新派生，澄清单状态（成员回来 → expired 变 awaiting）在下一次发布时照常刷新，#244 的行为合同不动。
- 其余发布分支（subscribers、fanOutToChildren、uplink、threadLinks）不碰。

## 备选与取舍

- 每连接缓存派生结果：引入失效问题，收益相同但复杂度更高，不取。
- 把派生移到 web 端：web 没有 registry/roster/journal 证据，会伪造判决（#244 明确只有持有 Thread 的 Host 能判定），不取。

## 验收

新增 `tests/ui-publish-projection.test.ts`（进程内 + 真实 WS）：

1. 一个带澄清的 Thread（`turns` 保持 1、提问者为 human，使 `answeredClarification` 每次派生都读 journal），挂 N=3 个真实 `kind:"ui"` WebSocket；在发布前安装 `store.findLastEvent` 计数，发布一个**关闭后仍持久化且不触发依赖重放**的事件（`order.reported`；`order.replied` 会触发重放与 `acceptAgentFinal`，计数不干净），只统计该次发布同步窗口内的调用次数，断言恰为 1（现状为 3，测试先红）。
2. **零 UI 连接**：同样的发布窗口内 `findLastEvent` 调用次数为 0（守住 headless 路径不因 hoist 变贵）。
3. 三个 UI 收到的 `thread/event` 帧的 `meta.clarification.state` 一致且与单 UI 时相同（保真）。
4. **无投影**的事件（Thread 不存在，`updateMeta` 返回 undefined）不带 meta。注意：已有 Thread 上的 heartbeat 是 live-only 但**仍带 meta**，这不是无 meta 的情形。
5. 现有 #244/#294 澄清测试与全量回归通过。

不主张延迟倍数；计数是确定性判据。