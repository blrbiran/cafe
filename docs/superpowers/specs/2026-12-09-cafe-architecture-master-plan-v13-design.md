# Cafe 架构演进总纲 v13（Round 97）

日期：2026-12-09。前篇：[v12](2026-12-08-cafe-architecture-master-plan-v12-design.md)（§10 实测）、[Round 96 账本](../plans/2026-12-09-round-96-execution.md)。状态：草案 → 独立评审（§9）→ 实现（as built 见 §10）。

## 0. 用户拍板（2026-12-09，Round 97）

1. 优先级不变：性能 > 技术债少 > 算法好 > 好维护 > 代码量少；「代码减半」「100×」是方向不是硬限。
2. **允许再断代一次：协议 3。** 所有 Host 一起升级，旧版本按 `PROTOCOL_VERSION` 拒绝；旧协议的兼容分支可以删。
3. 台账只给建议，由用户转给测试者（不直接改 `ledger/ISSUES.md`）。
4. 本轮做完合并到 main 并推送；卡住等人的事记进 handoff，其余继续做。

## 1. 测绘（四路只读审计 + 实测，2026-12-09，main @ Round 96 + `8303ce7`）

### 1.1 CPU（`perf-p99 --profile`，外部负载 13–20，三个 daemon 与压测客户端同一进程）

- SQLite `run` 20.5%（COMMIT 为主），socket `writev` 13.6%，`get/all` 6.6%；压测脚本自身解析 50 个标签页的每一帧 14.6%。
- 包含时间：`peer.receive` 26%（一事件一回调一组提交），`commitGroup` 17%，`recordEvent` 15%，`createOrder` 7%。
- 结论：剩下的主线程时间按「每单的事件数 × 每事件的提交/帧/编码」线性增长；数量级的提升只能来自**减少每单的事件、提交、帧和编码次数**，以及**把与写无关的工作移出热路径**。

### 1.2 写入（`perf-p99 --pages`，480 单 / 3 Host）

- 每单（三 Host 合计）：COMMIT 6.1 次、事件行 15.7 行、Thread 行 2.33 份、写页约 135。
- 真实 home（`~/.cafe/cafe.db`，只读查询）：每单约 7.8 个事件；TLS 下 67 单中 50 单有 `order.final-accepted`，平均 1,197 B，与 `order.replied`（1,206 B）几乎相同——**终答正文存了两遍**。
- **心跳**：从不落行（`live-only`），但每次仍开一个空的 `BEGIN IMMEDIATE/COMMIT`，并移动 `lastActivityAt` → 整行 meta UPDATE + `last_activity` 索引 + `channel_stats`（3–8 页），每 30 s、每个持有副本的 Host 一次。一个 10 分钟的单在 3 份副本上约 60 次 meta 写、200–400 页，**比整单其余部分还多**；`perf-p99` 的回复是瞬时的，看不到它。
- 离线回放（`sql-pages.ts compare`，基线 8,282 帧 / 60 单）：去掉 `events_totals`/`origin_seq_max` 触发器 −10.1%；`thread_participants` 改键去索引 −3.3%；`owner_delivery_data` 只在与 Order 不同时存 −2.3%；`event_assignments` 并入 `order_assignments` 约 −2.4%；搜索 contentless −1.7%；合计（不含合并创建事件）−20.4%。

### 1.3 读（`perf-read`，空闲）与读在负载下

- 200 行 snapshot / 列表 p50 约 22 ms（空闲），其中 `listThreadsByCreation` 的 JSON 解码 ~45%，响应编码 ~21%；负载下 p50 约 200 ms——**等在同一个事件循环里**。
- 扇出：一个事件 → 100 个标签页 + 100 个订阅者 0.04–0.06 ms，已是 O(1) 编码。

### 1.4 跨 Host（审计 + 复现）

已核实的三个缺陷：

- **D1 复制重试永不空闲（性能，已复现）**：`lag()` = `origin_seq_max.max_seq − replication_cursor.seq`，而游标只在**拉取**时前进；推送来的行和本机写的行从不推进它。任何 Host 一旦写过或收过事件，就永远「落后」，每 2 s 的重试把**所有历史上收到过推送的 Thread**逐个拉一遍空页（探针：3 Host、一单之后 4.5 s 内 6 次 flush、16 个空页；各 Host 甚至对自己的 origin 也报 `behind 3–4`）。开销随历史总量增长，不随真实滞后。
- **D2 Root 的周期拉取在 TLS 下不起作用**：`pullFromChildren` 用 `children.get(originHost)`，`children` 按显示 host 名为键，TLS 下 `origin_host` 是 `eventHostId`。只有连上那一刻的 `pullFromChild` 有效。
- **D3 Root 拉来的事件未鉴权**：`Replication.apply` 在 Root 上传 `from: undefined`（`daemon.ts:750`），`writeRecordedEvent` 跳过 `eventHostId` 校验和 `missingAssignmentEvidence`。一个子 Host 可以在 `events-since` 的回答里夹带其它 origin 的事件，Root 照单全收。

另：每个事件编码两次（`appendEvent` 里 `JSON.stringify` 一次，`publishedJson` 再一次）；每个事件一帧、一回调、一组提交；`order/relay` 又带一遍创建与指派。

### 1.5 客户端（审计）

只有 SSE 分帧、`orderReplyView`、`declineStartedNote` 共享；等待、续连、报告等待、错误码各写一份并已漂移。已核实的缺陷：

- **D4 Connector 不用 `orderReplyView`**（`discord-core.ts:223`）：会把 TLS 下尚待 owner 接受（`awaitingOwner`）或已被覆盖（`auditOnly`）的回复发到 Discord，漏掉 operator override 与 `final-accepted`。
- **D5 CLI 在 daemon 重启时放弃**：`cafe ask` 途中 daemon 重启 → 流提前结束 → 状态 `unknown`、退出 1；服务端早已支持 `?after=<eventId>`，没有客户端用。线程 SSE 不发 `id:` 行。
- **D6（待测试确认）Pi 重连后不重新订阅**：非 collect-all 的 `wait:true` 在 WS 重连后收不到回复，一直等到超时。
- 两种结果形状：HTTP `/result` 有 `taskStatus` 无 `declines`；WS `order/result` 有 `declines` 无 `taskStatus`。
- MCP / Connector 的 SSE 读循环没有 #258 的竞争修复（undici 忽略 abort 时会超出等待预算）。

### 1.6 代码与测试（审计）

- 「同一事件语义三份实现」**已不成立**：`reduceOrder` 是唯一状态转移，实时与恢复共用；ThreadMeta 折叠也只有 `applyThreadState`。残留：`backfillFinalReport` 自己再推一遍 `finalReport`；分页循环写了 6 遍。
- Identity/Teams 服务化：按 v9 方法重测，Identity 31 个依赖、Teams 25 个——**仍不满足 ≤15，不拆**。可拆的小片：团队路径/隔离/搬迁（12）、团队视图（11）、证据检查（4）。
- 协议 2 后不可达的兼容分支：约 14 处 `rootSupports(...)`、`host-auth-v1` 检查、registry 的发布分级、约 29 处「older daemon」回退；约 200–300 行产品代码 + 330 行测试。**前提**：明文模式下子 Host 不检查 Root 的 `protocolVersion`（只在 TLS 下检查）——先补上。
- 生产中关闭、只在夹具里打开的两个功能（严格 assignment relay、roster CAS/ack）：约 450 行产品 + 934 行测试，是最大的一块技术债——**要用户决定发布还是删除**（§5）。
- 测试：`cli-command-tree.test.ts` 47 行跑 22.5 s（118 次 `node bin/cafe.js --help`）；5 个起进程的测试文件不在 `PROCESS_TESTS`；98 个文件各自 `mkdtempSync`，25 个手写信封构造器；TLS 续期 6 个文件可表驱动合并。

## 2. 杠杆与取舍

按「每单成本」与「技术债」两轴排：

| # | 杠杆 | 收益 | 风险 | 本轮 |
| --- | --- | --- | --- | --- |
| L1 | D1–D3 修复（复制位置、TLS 拉取键、拉取鉴权） | 空闲 CPU 与随历史增长的工作归零；安全 | 低 | 做（§3.1） |
| L2 | 心跳不开组、不落 `lastActivityAt` | 长单每 30 s 每副本省 1 个空提交 + 3–8 页 | 低–中 | 做（§3.2） |
| L3 | 一次编码（`appendEvent` 的字符串直接作发布缓存） | 每事件少一次 `JSON.stringify` | 低 | 做（§3.3） |
| L4 | 协议 3：删兼容分支，统一结果形状，SSE `id:` | −200~300 行产品、−330 行测试；客户端少分支 | 低（版本检查已拒绝混跑） | 做（§3.4） |
| L5 | `final-accepted` 只带 `replyEventId`，不再复制正文 | TLS 每单每副本少 ~1.2 KB 与对应页 | 中（读侧要按引用取正文） | 做（§3.5） |
| L6 | 共享客户端等待模块（`@cafe/protocol/order-wait`） | 修 D4–D6；一处定义报告等待；−150 行 | 中 | 做（§3.6） |
| L7 | 侧表：participants 改键、owner payload 只存差异 | −5.6% 页 | 低 | 做（§3.7） |
| L8 | 测试：命令树进程内、`PROCESS_TESTS`、TLS 续期表驱动、共享信封夹具 | 全量墙钟 −20 s 以上；−300 行以上 | 低 | 做（§3.8） |
| L9 | 合并 `created + routed + assigned` 为一个创建事件 | −12% 页、每单少 1 次提交 | 中–高（causal-reorder、严格 relay、恢复） | **下一轮**（§4） |
| L10 | 统一复制流（批量帧、推送推进游标、连接时摘要交换，删 dirty/askAhead/pullLagged） | 每单帧与回调数减半；−400~500 行 | 中–高 | **下一轮**，L1 是它的第一步（§4） |
| L11 | 读移出主线程（只读 worker 连接） | 负载下读延迟与写解耦 | 中 | **下一轮**，先做 L3/L2 再量（§4） |
| L12 | 去掉 `events_totals`/`origin_seq_max` 触发器改内存聚合 | −10% 页 | 中（与「不加内存副本」的规矩冲突；L1 要用 `origin_seq_max`） | 不做本轮；L1 之后按数据再议 |

## 3. 本轮设计

### 3.1 复制位置（D1–D3）

**D1。** `origin_seq_max` 加一列 `applied`：本 Host 对该 `(thread, origin)` **连续**持有到的位置。触发器在插入 `events` 时维护：

```sql
INSERT INTO origin_seq_max(thread_id, origin_host, max_seq, applied)
  SELECT new.thread_id, new.origin_host, new.origin_seq, CASE WHEN new.origin_seq = 1 THEN 1 ELSE 0 END
  WHERE new.origin_host IS NOT NULL AND new.origin_seq IS NOT NULL
  ON CONFLICT(thread_id, origin_host) DO UPDATE SET
    max_seq = MAX(origin_seq_max.max_seq, new.origin_seq),
    applied = CASE WHEN new.origin_seq = origin_seq_max.applied + 1 THEN new.origin_seq ELSE origin_seq_max.applied END;
```

- 同一行本来就要更新（`max_seq`），**不多写页**。
- `ReplicationPositions.advance()`（拉取消费到某位置，含合法跳过的）同时 `UPDATE origin_seq_max SET applied = MAX(applied, ?)`（只更新已有行）。
- `lag()` = `max_seq − MAX(applied, cursor) > 0`。本机写的 origin 从 1 连续，自然不落后；推送按 origin 顺序到达时 `applied` 随之前进；乱序或中途加入的 Thread 留下真实空洞，由下一次重试拉取一次补齐（游标推进到对方最大值后 `applied` 跟上）。
- 迁移（启动一次，kv 标记 `originAppliedBuilt`）：`ALTER TABLE origin_seq_max ADD COLUMN applied INTEGER NOT NULL DEFAULT 0`；重建触发器（`DROP TRIGGER` + 新建）；按 `COUNT(*) = MAX(origin_seq)` 判定无空洞的组直接 `applied = max_seq`，其余取 `replication_cursor.seq`。`rebuildEventTotalsIfNeeded` 的整表重建同样算 `applied`。**必须有「在带旧库的 home 上启动 daemon」的测试**（用户规则）。
- 测试：一次实时问答之后所有 Host 的 `lag()` 为空、5 s 内不再服务 `events-since`（探针转正）；乱序到达后补齐。

**D2。** Root 的周期拉取按 `origin_host` 找对应子 Host 的连接：明文按 host 名，TLS 按 `peer.hostIdentity.hostId`。抽一个 `childForOrigin(origin)`。测试：TLS 子 Host 丢了一次推送，Root 不重连也能在重试中补上。

**D3。** Root 从子 Host 拉取时，`apply` 带上该子 Host 的 `peer`（`from: peer`），走与推送相同的 `eventHostId` 校验和证据检查；**只接受 origin 就是该子 Host 的事件**，其余丢弃并记日志（每个 origin 的事件只向 origin 本身拉）。子 Host 向 Root 拉取保持 `from: uplink`（Root 是可信中继）。测试：子 Host 在 `events-since` 里夹带别的 origin 的事件，Root 不写。

### 3.2 心跳

- `prepareEventDisposition` 判为 `live-only` 的事件不进 `store.group`（不开事务）。
- 心跳只续租约、更新内存里的活跃时间（实时卡片仍显示「x 秒前活跃」），**不安排 meta 落盘**；`lastActivityAt` 落盘只随有内容的事件。重启后活跃时间回到最后一个有内容事件的时间——可接受：租约本身就以内存为准，恢复时按持久证据重新协调。
- 观察者摘要（#261）本来就不看心跳，不变。
- 测试：`thread-state` 里「心跳后 `lastActivityAt: 4`」的断言改为「内存里移动、不触发落盘」；新增「一个工作中的单收到 N 次心跳，COMMIT 数不变」。

### 3.3 一次编码

`Store.appendEvent` 已经 `JSON.stringify(env)` 得到要存的字符串；把它交给 `wire.ts` 的发布缓存（`WeakMap<ThreadEnvelope, string>`），`publishedJson` 命中即用。同一字符串在 Root 转发入站事件时也直接复用（入站帧解析出的对象在写入时同样得到其存储字符串）。测试：`fanout-encode` 计数从 2 次变 1 次。

### 3.4 协议 3

- `PROTOCOL_VERSION = 3`。明文模式下子 Host 也检查 Root 握手里的 `protocolVersion`（补 §1.6 的前提）。
- 删除：所有对协议 2+ 必然具备的功能的 `rootSupports(...)` / `meta.features.includes(...)` 分支（`teams`、`channels`、`team-child-view`、`human-clarifications`、`ordered-replication-v1`、`host-auth-v1`），旧的 `team/upsert` 之外的 legacy else 臂按审计逐个核对后删；kv `backfill` 回退；「older child does not announce」的 catch；registry 的发布分级；CLI/Web 里「older daemon」回退（逐处核对，只删针对协议 1/2 旧 daemon 的）；`capabilities.test.ts` 的混跑用例。
- `FEATURES` 列表保留给仍有意义的（夹具门控的两个功能等），删掉已无分支依赖的。
- 结果形状统一为 `{ status, taskStatus, finalReplyAt, replies, reports, declines, order? }`（HTTP `/result` 与 WS `order/result` 共用 `projectOrderResult`；`declines` 仍只给有权限的调用者）。
- 线程 SSE 每帧带 `id: <eventId>`，`after=` 作为续连游标写进文档。合成的关闭事件（`…:previous`）不发 `id:`。

### 3.5 `final-accepted` 按引用

- 协议 3 的 `order.final-accepted` 不再带 `text`/`attachments`，只带 `replyEventId`（已有）。读侧需要正文时按 `replyEventId` 取被接受的那条 `order.replied`（同一 Thread、点查 `event_id` 主键）。
- `orderReplyView` 是纯函数，接受一个可选的「按 id 取回复」回调；折叠（`applyThreadState`）与结果投影（`projectOrderResult`）在 daemon 里传入回调（折叠时被接受的回复必在其前：`matchesAcceptedReply` 已保证）。客户端拿到的线程流与结果里，daemon 在**出站视图**里把正文补回（`publishedJson` 之前），客户端协议不变——只有 Host 之间复制的事件形状变化。
- 旧行（带 `text` 的）照读。
- 测试：TLS 子 Host 的终答被接受后，Root 与 owner 的结果、线程页、Web 帧里正文完整；存储里 `final-accepted` 行不含正文。

### 3.6 共享客户端等待模块

新建 `packages/protocol/src/order-wait.ts`（导出 `@cafe/protocol/order-wait`；不引入 `client.ts`/Node 模块，浏览器可用）：

- 纯：`CafeApiError` + `parseApiError`；`routingFailure(decision)`；`OrderOutcome` + `reduceOrderEvent`（唯一一处用 `orderReplyView`）；`awaitingReport(outcome, pendingChildren)`（取 CLI 现在的语义：未定 taskStatus 但有未完成子任务算工作中，排除未答的澄清）。
- 传输：`followOrder(transport, threadId, orderId, { signal, after })`：#258 的竞争读、断流后带 `after=<最后一个真实 eventId>` 退避重连（受调用方预算约束）、收到关闭即结束；`waitOrder(...)`：在 `followOrder` 上叠加报告等待（轮询 `/result`，宽限期由调用方给）。
- 接入：CLI `follow.ts`、MCP `waitOrder`、Connector `followAndSend`（修 D4，并能发报告）改用它；Pi 留在 WS，只用 `reduceOrderEvent` 与 `routingFailure`，并在重连后重新订阅所有未结束的等待（修 D6，先写失败测试确认）。各入口保留自己的文案、退出码、预算和澄清交互。
- 测试：新增表驱动的 `order-wait-contract.test.ts`（报告等待、永不结束的流与停止、事件分类、错误解析、断流续连），删除被它覆盖的重复用例；各入口只留文案与退出码断言。

### 3.7 侧表

- `thread_participants` 主键改为 `(agent_id, thread_id)` WITHOUT ROWID，删掉 `thread_participants_agent` 索引；按线程删的语句改为在内存里算差集后逐键删。#255 的「按 agent 查参与的 Thread」走主键前缀。
- `owner_delivery_data`：只在 `forTarget` 与原 Order 不同（变体或过滤过的历史）时存；相同时按创建事件重建并校验 `bodyHash`。
- 两项都先用 `--pages-save` 录制 + `sql-pages.ts compare` 复核收益，再做计划审计（`query-plans.test.ts` 加对应语句）。
- 迁移：`thread_participants` 重建由 daemon 持写者租约时调用（沿用 v12 A4 的 `rebuildWithoutRowid` 做法），带旧库启动测试。

### 3.8 测试

- `packages/cli/src/main.ts` 导出 `buildProgram()`；`cli-command-tree.test.ts` 在进程内渲染帮助。保留一条真正起进程的冒烟。
- `vitest.config.ts` 的 `PROCESS_TESTS` 补上起进程的文件（按审计名单核对）。
- TLS 续期 6 个文件合成一个表驱动文件；`tests/fixtures/journal.ts` 提供信封/Meta/临时 Store 构造器，先迁移手写构造器最多的文件。
- 删除随 §3.4 失效的测试；`tests/harness/pair.ts` 若无人用则删。
- 不删：查询计划、WITHOUT ROWID、每事件提交数、增量写等性能守卫；golden fixtures。

## 4. 下一轮（本轮不做，写进 handoff）

1. **L9 一个创建事件**：`order.created` 带上路由决定与指派（形状同 `order.replaced`），异步路由时 Thread 卡片在路由完成前只在内存；`order.assigned` 只留给严格 relay 与延迟指派。验收：causal-reorder、恢复 golden fixture、`host-event-auth`。
2. **L10 统一复制流**：`thread/events{threadId, origin, fromSeq, events[]}` 一提交一帧；推送推进 `applied`（L1 已做）；连接时交换开着的 Thread 的 `origin_seq_max` 摘要 + 高水位，删 dirty 集、`replication-dirty`、`askAhead`、`pullLagged`；`order/relay` 只带投递引用。因果暂存（`pending_events`）保留，直到依赖位置的 ADR。
3. **L11 读移出主线程**：只读 worker 连接服务 snapshot/列表/搜索；先在 L2/L3 之后重测负载下的读延迟。
4. 合并 `delivered`/`acked`：高风险，先不碰。

## 5. 等用户

1. **严格 assignment relay 与 roster CAS/ack**：生产关闭、只在夹具中打开，约 450 行产品 + 934 行测试。发布（广告其 feature，删旧路径）还是删除？本轮不动。
2. 去掉 `events_totals`/`origin_seq_max` 触发器（−10% 页）要在内存里维护聚合，与「不加内存副本」的规矩冲突；本轮不做。
3. 一次性启动修复（`backfillFinalReport(s)` 等，约 85 行）：协议 3 是断代，但删除它们意味着从很旧的版本直接升级的 home 不再被修复。默认保留。

## 9. 独立评审（2026-12-09，`ecc:architect`，只读对码；2 CRITICAL / 8 IMPORTANT / 9 MINOR，全部采纳，优先于 §2–§3）

| # | 级别 | 发现 | 处置（实现以此为准） |
| --- | --- | --- | --- |
| 1 | CRITICAL | D1：拉取从「持有的最大位置」开始，`max_seq` 以下的空洞永远拉不到，新 `lag()` 永远非空 | 拉取从 `MAX(applied, cursor)` 开始；对方已给完且没有更多时，把游标结算到本机最大位置（空洞在这条链路上不可补） |
| 2 | IMPORTANT | 谁也补不了的空洞会让子 Host 每 2 s 永远忙 | 同上的结算；验收是「收敛后不再服务 `events-since`」 |
| 3 | MINOR | 触发器只 +1、不向前追；乱序到达要多一次拉取 | 接受（一次拉取即结算） |
| 4 | MINOR | 迁移顺序：ALTER → DROP → CREATE → 回填 | 照做；`ALTER` 在 `rebuildEventTotalsIfNeeded` 之前；带旧库启动测试，且变异验证 |
| 5 | CRITICAL | D3 原写法：Root 拉取所有 origin，带 `from: child` 时别的 origin 会 `bad_identity` 中止整个拉取 | `Replication` 按调用传 `from`；TLS 链路只要该子 Host 的 origin，页里夹带的别的 origin 丢弃并记日志、不抛 |
| 6 | IMPORTANT | 明文没有 `hostIdentity`，「只认本 origin」只是过滤 | **实测更进一步**：明文没有因果暂存，限制 origin 会让「回复先于另一子 Host 写的创建」被丢（`direct-links` 失败）。所以 D3 只用于 TLS 链路；明文保持原样（拉全部 origin、`from` 不变） |
| 7 | MINOR | D2：旧行的 origin 可能仍是 host 名 | `childForOrigin` 先按名、再按 hostId |
| 8 | MINOR | 子 Host 拉取的 `fetch` 与 `from` 可能不是同一链路 | 子 Host 只在 uplink 在线时拉，`from` 仍是 uplink |
| 9 | IMPORTANT | §3.5 破坏「一条线上字符串」 | **§3.5 推迟到 L10**（Host 线格式与客户端视图分开那一轮） |
| 10 | IMPORTANT | §3.5 有大量服务端读者要正文（搜索、附件、history、resume-results、摘要、follow-up、`matchesAcceptedReply`…） | 同上，推迟 |
| 11 | IMPORTANT | 「被接受的回复必在前」只在做证据检查处成立 | 同上；D3 先落地 |
| 12 | IMPORTANT | §3.4 有几处不是协议兼容：`caller-auth-v1`（mcp）、`rosterShared` 也表示「握手过」、「older child」的 catch 是未处理拒绝的唯一兜底、两个夹具门控、`team-sessions` 客户端门（§4 决定） | 删除清单收窄：只删对 `teams`/`channels`/`team-child-view`/`human-clarifications`/`ordered-replication-v1`/`host-auth-v1` 的判断；`rosterShared` 改为在线/握手判断；保留会记日志的 catch；夹具门与 `team-sessions` 不动 |
| 13 | MINOR | 明文子 Host 检查不是前提（Root 两种模式都拒绝）；协议 3 要求所有 pi/omp TUI 与 Web 标签页重启 | 仍加子 Host 检查（纵深），理由改正；重启写进 handoff |
| 14 | IMPORTANT | §3.2 `lastActivityAt` 读者；内存里被心跳移动的 meta 会被下一次落盘带走 | 心跳不再移动 `meta.lastActivityAt`；另记内存 `liveActivityAt`，只在视图里合并。重启后长单丢失心跳时间（Discord `newThreadAfterHours`、Web 排序、mirror since）——写进 handoff |
| 15 | MINOR | §3.3 成立；只在非重复追加时写缓存 | 照做 |
| 16 | IMPORTANT | §3.7 participants 改键会让每次 meta 写的 `WHERE thread_id = ?` 变全表扫描；`deleteThreads` 不删 participants（泄漏） | participants 改键**推迟**；先修泄漏；`owner_delivery_data` 一半照做并加重启测试 |
| 17 | MINOR | `forTarget` 依赖 registry；相同时安全 | 加重启测试 |
| 18 | MINOR | 文中 D4、`buildProgram` 已过时 | 已在 §10 记录 |
| 19 | MINOR | `./order-wait` 要加进 package exports 与打包；`/result` 的 `declines` 授权 HTTP 与 WS 不同 | 照做；授权规则写进模块注释 |

**另：实测发现的回归风险（评审未提）。** 永不空闲的 `lag()` 恰好是「链路一直在线时丢了**最后一个**推送」的唯一补救：接收方看不到尾部缺失。修 D1 后改为有意的机制：每个重试周期，子 Host 把本周期**触及过**的 Thread（自己写的或收到的，或 Root 提示推送过的）的位置发给 Root；Root 回答它多持有的（子 Host 拉），并拉取子 Host 多持有的自己 origin 的事件；Root 每周期给每个子 Host 发一帧「本周期推给你的 Thread」提示。开销随活动而非历史；重连时仍做一次有界的全量比较。

## 10. as built 与实测

### 10.1 按批次（与 §3、§9 的差异）

- **§3.1 D1–D3**（`aaa5649` + `277f8b3` + `134e27f` + `f9f5b55`）。
  - 已按 §9 做。
  - 另外修了多 Host 压测和计页暴露的 5 个问题：
    1. 复制应用拉取的事件时一律 `skipTrack: true`。owner 若先经拉取拿到终答，tracking 收不到；之后推送到达时又被当作重复，Order 永不关单。main 上也会发生，只是很少。现改为：当前在跟踪的 Order 照常喂给 tracking。
    2. 补洞拉取从 `applied` 开始，会重放本机已持有的行。重启后去重集为空，这些行若按别的 Host 的编码存储，就会触发「event ID conflict」，中止整次拉取。现改为跳过已持有的行（主键点查）。
    3. 触发器只 +1，不向前追。目标 Host 经 relay 先收到创建和指派、后收到 routing（顺序 1、3、2），每个跨 Host 的单都会留下一个假空洞。现在会追过已持有的行；只有乱序到达才付出索引探测的开销。
    4. 位置比较只报持有的行，不报「已到达的位置」（含消费后合法跳过、记在游标里的位置），两侧都把跳过的位置看成「对方领先」。两侧都已改。
    5. 重试周期会拉取瞬时空洞（后一个位置早几毫秒到达）。现在只拉跨过一个周期仍在的空洞；重连时全量拉取。
  - 明文链路不做 D3：明文没有因果暂存，限制 origin 会丢事件。
- **§3.2 心跳**（`2d3ad05`）：用内存里的 `liveActivity` 记活跃时间，出站视图合并；`updateMeta` 不再折叠心跳。
- **§3.3 一次编码**（`a509365`）：契约测试已做变异验证。
- **§3.4 协议 3**（`8d142ec`）。删除清单按 §9#12 收窄，此外还保留了：
  - `host-auth-v1` 检查：`tls-peer-pin` 钉住，安全优先；
  - HTTP `/result` 仍不带 `declines`：`observer-read` 钉住。WS 结果补上了 `taskStatus` 和 `finalReplyAt`。
- **§3.5** 推迟。
- **§3.6**（`8f589df` + `4c17794`）：
  - 新增 `@cafe/protocol/order-wait`，CLI、MCP、Connector 都用它。Connector 关闭续连，由 outbox 恢复负责重试。
  - 格式错误的帧直接抛错，不当作断流。
  - Pi 只修了重连（D6，`287387f`），没有接这个模块。
- **§3.7**：只做了 `owner_delivery_data` 和 participants 泄漏（`3d1ab3f`）。participants 改键推迟。
- **§3.8**：命令树改为进程内渲染，起进程的测试归入 process 组（`898d5bd`）；TLS 续期测试合并（`81af4ca`）。共享信封夹具未做。
- **另修**（不在 spec 里）：
  - `taskReported` 改按事件顺序判断（`8303ce7`）；
  - Connector 改用 `orderReplyView`（D4，`27c748a`）。

### 10.2 实测

- **写入**（`perf-p99 --pages`，480 单 / 3 Host，与 main 交错）：写页 64,173 对 68,387（−6%）；COMMIT 3,099 对 3,062（持平）。差别主要来自：owner payload −480 行，以及 Thread 行 UPDATE 次数与 main 持平（心跳不再落盘，长单的收益在压测之外）。
- **吞吐与延迟**（`perf-p99` 交错 3 对，外部负载 57–78，噪声大）：
  - 吞吐：main 68.7 / 38.8 / 56.1 单/秒，分支 71.5 / 59.1 / 61.1；
  - 往返 p99：main 384 / 572 / 472 ms，分支 301 / 385 / 419 ms。
  - 三对方向一致，分支更好，但负载太高，不足以给出可信的倍数。
  - 更早一组 3 对是在负载 50–90 时测的，方向不一致，不作结论。
- **多 Host 压测**（7 个文件 × 4 路并行 × 3 轮）：
  - 修复上面第 1、2 两个问题之前：分支 11/12、4/12、8/12，main 12/12、10/12、12/12；
  - 修复之后：分支 12/12 ×4 轮，main 12/12 ×3 轮。
- **门禁**：
  - 全量 333 个文件 / 1,981 条通过；
  - `routing:eval` 67/67；`authority-drill` 11/11；web 检查与构建；`test:release` 19/19。
- **代码量**（对 main）：packages +779/−300，tests +835/−203。

### 10.3 下一轮的入口

§4 的 L9（一个创建事件）、L10（统一复制流：批量帧、连接时交换摘要，删掉 dirty、askAhead、pullLagged）、L11（读移出主线程）；§5 的等人事项。
