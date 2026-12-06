# #319：一次发布只做一次 UI 投影

目标：一次 Thread 事件发布对所有浏览器 UI 连接只计算一次派生视图（`withClarificationState`），不再随连接数重复读 journal。只改 `publishRecordedEvent` 的 UI 分支；不改授权、可见范围、journal、协议方法、其他消费端（Agent 订阅者、Host 中继、直连、SSE）。

## 现状与代价（已核对源码）

`packages/daemon/src/daemon.ts:6482` 在 `for (const ui of this.uis)` 循环体内调用 `this.withClarificationState(meta)`。该函数在澄清单上会走：

- `answeredClarification(meta)` → `store.findLastEvent(meta.file, …)`（读该 Thread 的 journal）；
- `parentCancelled(parent)` → `closingEvent(parent.threadId, parent.orderId)`（可能读父 Thread journal）；
- `mirrorOf(meta)` → `marks()`（KV 读）与 `dropMarks`（可能 KV 写）。

同一份 `meta` 在同一时刻对所有 UI 连接产生完全相同的派生结果，N 个标签页就付 N 次相同的读。这是随「连接数 × 事件速率」增长的浪费，与历史长度无关，但在长澄清单上每次读本身已不小。

## 方案

在 UI 循环之前计算一次 `const uiMeta = meta ? this.withClarificationState(meta) : undefined`，循环内只 `ui.notify(Methods.threadEvent, { env, ...(uiMeta ? { meta: uiMeta } : {}) })`。

- 循环内不再有任何派生计算或持久读写。所有 UI 收到的是同一个对象引用；`Peer.notify` 对每个连接独立 `JSON.stringify`，不存在共享可变状态问题（notify 后 daemon 不改这个对象；web 端各自解析各自的副本）。
- `mirrorOf` 的副作用（关闭单的 mark 清理）从「每个 UI 一次」变为「每次发布至多一次」；清理是幂等删除，语义不变。没有 UI 连接时不再计算（现状也不计算——循环体为空）。
- 不引入缓存、不跨发布复用：每次发布仍重新派生，澄清单状态（成员回来 → expired 变 awaiting）在下一次发布时照常刷新，#244 的行为合同不动。
- 其余发布分支（subscribers、fanOutToChildren、uplink、threadLinks）不碰。

## 备选与取舍

- 每连接缓存派生结果：引入失效问题，收益相同但复杂度更高，不取。
- 把派生移到 web 端：web 没有 registry/roster/journal 证据，会伪造判决（#244 明确只有持有 Thread 的 Host 能判定），不取。

## 验收

新增 `tests/ui-publish-projection.test.ts`（进程内 + 真实 WS）：

1. 一个带澄清的 Thread（走真实 `escalate` + `humanClarifications` 入口或直接构造带 `clarification` 的 meta + journal），挂 N=3 个真实 `kind:"ui"` WebSocket；在发布前安装 `store.findLastEvent` 计数，发布一个该 Thread 的**非创建类**事件（如 heartbeat 之外走 persist 的 replied/acked），只统计该次发布同步窗口内的调用次数，断言恰为 1（现状为 3，测试先红）。创建类事件的发布还会触发依赖重放等其它合法 `findLastEvent` 调用，计数须排除或选用不触发重放的事件类型。
2. 三个 UI 收到的 `thread/event` 帧的 `meta.clarification.state` 一致且与单 UI 时相同（保真）。
3. 无 meta 的 live-only 事件（heartbeat）不带 meta，行为不变。
4. 现有 #244/#294 澄清测试与全量回归通过。

不主张延迟倍数；计数是确定性判据。