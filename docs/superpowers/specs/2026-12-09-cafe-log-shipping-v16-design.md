# cafe 架构演进 v16：L10 完整版合订本 —— Host 间按接收方位置的日志传送（协议 5）

> 上一版：[v15](2026-12-09-cafe-log-shipping-v15-design.md)。v15 的 §2 是正文，§9（第一次评审）和 §9.2（复审）的处置优先于 §2。本文把这些处置全部并进正文，**没有覆盖正文的评审附录**：本文就是设计本身，v15 只作历史记录。#319 总纲的优先级不变：性能 > 技术债少 > 算法好 > 好维护 > 代码量少。
>
> 与 v15 处置的不同之处都标了「**v16 改**」。一共六处，每处都用一个更简单的机制同时关掉了一个 CRITICAL 和它的处置带出来的问题（§7.3）。
>
> **rev.2（Round 100）**：第三次独立评审（2 CRITICAL、7 IMPORTANT、10 MINOR、新不变量 N22–N28）的处置全部并进正文，同样没有覆盖附录。改动处标「**rev.2**」，每条发现由哪一节关闭见 §13。schema 版本顺延：v4 已被本轮另一项改动占用，阶段 1 是 **schema v5**，阶段 2 是 **schema v6**。

## 0. 状态与读法

- **本文只有设计，没有代码。** 实现的前提是一次 0 CRITICAL 的独立评审（Round 99 用户拍板）。第三次评审有 2 个 CRITICAL，已在 rev.2 并入（§13），所以 rev.2 的改动还要再评审一次（§12）。
- **先做存储层（阶段 1，§9）。** 存储层不改协议，在协议 4 下就能单独上线并单独评审。链路层（阶段 2，协议 5）要等存储层合并以后才开始。
- 阅读顺序：§2 模型 → §3 存储层 → §4 链路层 → §5 不变量 → §7 前两次评审的追溯 → §13 第三次评审的处置 → §8 备选方案与推荐 → §9 分阶段。

## 1. 现状（main @ Round 100，`92b1b80`，对码）

Host 间复制靠「推送 + 事后比位置 + 拉补」三层叠起来：

| 机制 | 位置（`packages/daemon/src`） | 做什么 |
| --- | --- | --- |
| 推送 | `daemon.ts` `publishRecordedEvent` → `uplink.notifyBatched` / `fanOutToChildren` | 发布时每提交一帧 `thread/events`。Root 的扇出按**内存** `registry` 选子 Host |
| dirty 集 | `markBackfill`（4 处调用）、`saveBackfill`、kv `replicationDirty`/`backfill` | 子 Host 在 Root 离线时记下写过的 Thread；每次标记都把整个数组重写进 kv。启动时读这两个 kv（`daemon.ts` 约 779 行） |
| 子 Host 重试 | `retryReplication` → `flushBackfill`（每 2 s）：dirty 遍、`pullLagged`、`askAhead` | `askAhead` 发 `thread/replication-state`，带最近 500 个或本周期碰过的 Thread |
| Root 提示 | `replicationHints`、`sendReplicationHints`（每 2 s）→ 子 Host 的 `replicationTouched` | 告诉子 Host「这些 Thread 推给过你」，让它下一个周期去比 |
| Root 拉子 Host | `pullFromChild`（`thread/replication-dirty`）、`pullFromChildren`（`persistentLag`），以及 `replicationState` 处理函数里的反向拉取 | Root 从子 Host 补自己缺的 |
| 拉取本身 | `replication.ts` `Replication`（229 行）：每个 `(Thread, origin)` 一次 `thread/events-since`，按时间 k 路归并 | 补洞 |
| 位置 | `origin_seq_max.max_seq`/`applied`（触发器维护）、`lag()`、`advance` | 每个 `(Thread, origin)` 已无洞到达的位置 |

这些机制都在猜「对方收到没有」。对码时看到的代价：

- **主线程开销。** Root 的 `replicationState` 处理函数对请求里的每个 Thread（上限 1000）各发 2 条查询（`originsOf`、`reachedOf`）。在负载下，每个活跃的子 Host 每 2 s 来一次。Round 98 的测绘里，主线程的瓶颈就是 `commitGroup` 加上 SQLite `run`。
- **空闲不为零。** 只要上一个周期有活动，就有提示帧和比对请求。
- **与推送赛跑的拉取和 `advance` 写**：`persistentLag` 只是把它们推迟了一个周期。
- **可证明的缺口与现存行为**：
  - (a) **孤儿事件**（rev.2 更新）：回复先于创建到达时，`writeRecordedEvent` 先 `rememberEvent`，之后 Thread 不存在就不写。Round 100 的临时修复（`fa529d1`）加了内存集合 `orphanEvents`（上限 1 万，重启即丢）：这样的 id 仍留在 `seen` 里，同时记为孤儿；Thread 建起来以后再收到同一事件，就照常应用。它修好了「之后的重送被当重复丢掉」，但孤儿事件**本身**仍然没写进任何地方，只能等对方重送；在协议 4 下，重送靠拉补路径碰巧经过。阶段 1 用「孤儿不进 `seen`」替换这个集合（§3.4）。
  - (b) Root 重启后、子 Host 的 Agent 还没注册时，扇出找不到该子 Host（v14 §9 #2）。
  - (c) `askAhead` 只比最近的 500 个 Thread。
  - (d) **已持有事件的重送不是无副作用的**（rev.2）：`seen` 在重启后是空的，重送的已持有事件会再走 `noteHostSeen`、`updateMeta`（`lastActivityAt` 可能被旧事件往回改）和发布。
  - (e) **`stopped` 被当成跳过**（rev.2）：`writeRecordedEvent` 在 `this.stopped` 时返回 `skipped`，调用方分不出「确定跳过」和「没做」。
  - (f) **删除后的重建今天能工作**（rev.2）：`deleteThreads` 同时删掉 `origin_seq_max`（`store.ts` 约 1984–1987 行），重建的 Thread 从干净状态开始。墓碑设计不能破坏这一点（§3.5）。
  - (g) **断电后 `origin_seq` 重用**（rev.2）：`nextOriginSeq` = 本 Thread 中该 origin 的 `MAX(origin_seq) + 1`（`store.ts` 约 1416–1426 行）。WAL 尾丢失后，已经发出去的序号会再分给新事件，两个方向都会发生。

## 2. 模型

**每条「子 Host ↔ Root」链路的每个方向，都是一条有序日志的传送：按发送方的落盘顺序，位置由接收方持有。** 两个方向互相独立，Root 和子 Host 用同一套代码。直连（ADR-0004）仍是 live-only、尽力而为，不进日志。

- **发送方日志** = 本机 `events` 表，按 rowid 排序。rowid 由存储层保证单调、跨崩溃不重用（§3.1）。单连接、串行事务，所以 rowid 顺序 = 提交顺序 = 本机的因果顺序。
- **日志身份**（rev.2）= `(logId, epoch)`。`logId` 换库时变，`epoch` 每次打开日志时变（§3.1）。每个响应和每一帧都带身份，接收方据此识别换库和恢复的旧库（§4.4）。
- **接收方位置** = `(peerKey, logId) → { epoch, pos }`：已经应用（或确定地越过）的最后一个发送方 rowid，以及见过的最大纪元。
- **发送方从不认为某个位置「已送达」。** 它只在内存里记着本连接上「送到了哪里」（`sentUpTo`），断开即丢。
- **缺口在帧到达时发现**：每帧带 `after`，接收方的位置 ≠ `after` 就丢弃整帧，从自己的位置分页追赶（go-back-N）。
- **相关性**：Root → 子 方向按持久的 `thread_hosts` 过滤（§3.3）。子 → Root 方向按 origin 过滤（§4.2）。帧和分页用**同一个**相关性函数。

## 3. 存储层（阶段 1，不改协议）

### 3.1 单调的日志位置：每次打开日志开一个新 rowid 纪元（关 C3、R4；**v16 改**；rev.2：I4、C2）

- kv `logId`：建库时随机生成，从不改变。
- kv `logEpoch = { n, run }`：`n` 每次打开日志加 1；`run` 是每次打开时新生成的 64 位随机数（rev.2，见下文「为什么要 `run`」）。
- 常量 `EPOCH = 2^36`。`node:sqlite` 默认把整数读成 JS number，精确上限是 2^53，所以最多 2^17 个纪元。每个纪元能装 6.9×10^10 个事件，按 1000 事件/秒算约 795 天。
- **只有持写租约的 Store 打开日志**（rev.2，I4）。`Store` 的构造函数不再碰纪元：
  - 守护进程在 `acquireWriterLease`（`index.ts`）之后构造 `Store`（`daemon.ts` 约 580 行），然后在任何事件写入（包括启动时的 journal 导入 `importPage`）、任何链路建立之前，显式调用 `store.openLog()`。
  - 其他打开 `Store` 的地方不调用它：自带 Store 的 Supervisor（`supervisor.ts` 258 行）、connector CLI（`cli/src/connector.ts` 170、184 行）、测试辅助工具。它们只读事件，或者只写别的表。
  - 事件插入辅助函数在日志未打开时**抛出**（`log_not_open`）。这样非租约的 Store 不可能插事件，也不可能各开一个纪元、互相顶掉对方的 `logEpoch`。
- **`openLog()`**：
  1. `PRAGMA synchronous = FULL`。
  2. 在一个事务里：`n = logEpoch.n + 1`；`n ≥ 2^17` 就 fail-stop（rev.2，I4）；`base = n × EPOCH`；断言 `MAX(events.rowid) < base`，不成立就拒绝打开（不变量破坏）；写 `logEpoch = { n, run: 新随机数 }`；`COMMIT`。
  3. `PRAGMA synchronous = NORMAL`。之后 `nextRowid = base`。
- **为什么够**：FULL 提交使它之前的整个 WAL 持久，所以 `logEpoch` 落盘了。上一次运行发出过的任何 rowid（包括断电时随 WAL 尾一起丢掉的）都落在 `[(n−1)·EPOCH, n·EPOCH)` 里，本次运行的 rowid 全部 ≥ `n·EPOCH`。所以不需要干净关停标记，也不需要 `eventsRowidFloor`。v15 的 R4 是「标记在 NORMAL 下不持久」，这个问题随标记一起消失。
- **为什么要 `run`**（rev.2，C2 的细化）：纪元号只防**同一个库**的回退。从备份恢复的库可能停在 `n − 1`，重新打开后又是 `n`，与接收方见过的纪元号相同，却会把 `[n·EPOCH, …)` 里的 rowid 再发一遍。`run` 让「同号不同次」可以区分（§4.4）。
- **所有** `INSERT INTO events` 走同一个辅助函数，显式写 `rowid = nextRowid++`。包括 `appendEvent` 和 `importPage`，今天两处各写一遍 INSERT（I8）。
  - `nextRowid` 永不回退：回滚留下的 rowid 空洞无害。
  - 每次插入不多发任何语句。
- **纪元用尽**：在最外层 `BEGIN` 之前检查。如果 `nextRowid > base + EPOCH − 2^20`，就先按上面三步开新纪元。实际上不会发生；测试注入一个小的 `EPOCH` 来覆盖这条路径。
- **`events` 不得 VACUUM。** `events` 的主键是 `event_id TEXT`，rowid 是隐式的，VACUUM 可能给它重新编号。今天代码里没有 VACUUM；将来要加，就必须同时换 `logId`（M2）。
- rowid 冲突（`events` 的 rowid 主键约束）是不变量破坏，fail-stop（R11）。
- 顺带删除：`deleteThreads` 里为镜像和搜索水位做的 `clampTo` 钳制。rowid 不再重用，就不需要它了（M6）。
- **跳号的两个副作用**（rev.2，MINOR 4），都计入阶段 1 的 +1% 页数门禁：
  - **镜像滞后显示**：`journal-mirror.ts` 的 `lag = MAX(rowid) − cursor`。纪元跳过以后，游标还在上一个纪元，这个差会显示约 2^36。改为：`lag = MAX(rowid) − max(cursor, base − 1)`，游标落在旧纪元时，再加上 `(cursor, base)` 里的行数（`/api/health` 读取时数一次，不在提交路径上）。
  - **varint 变长**：rowid ≥ 2^36 时，表 B 树的键和每个 `events` 索引条目里的 rowid 都要 6 字节，今天的规模下约 3 字节，每个索引条目多 3–4 字节。

### 3.2 提交行表：帧由提交出来的行构造，而不是由发布路径构造（关 C1、R1、R5、R7；rev.2：MINOR 2）

- `Store` 为当前最外层事务维护一张内存**行表** `journal`，里面的项按发生顺序排列：
  - 事件行 `{ rowid, threadId, originHost, originSeq, json, via? }`。`via` 是这一行从哪条 Host 链路收进来的（本机起源的行没有）。`originHost`/`originSeq` 取自列，不取自 JSON（rev.2，MINOR 8）。
  - `thread_hosts` 新增项 `{ threadId, host, since }`（§3.3）。
  - 相关性缓存的填充项与失效项（rev.2，I1，§3.3）。
- **随回滚截断**，与今天的 `committed.length` 用同一组位置：
  - `SAVEPOINT` 记下长度，`ROLLBACK TO` 时截回去。
  - `ROLLBACK`、`COMMIT` 失败、`lostWholeTransaction` 时清空。
  - 实现上，这四处与 `committed` 共用一个辅助函数，不允许各写一份（R7）。
- **提交钩子** `onCommitted(journal)`：在 `commitGroup` 和最外层 `transaction()`（`durably()` 也走它）的 `COMMIT` 成功之后、`onGroupCommitted` 与 after-commit 动作之前调用（R5）。钩子按顺序做三件事：
  1. 按顺序把行表里的缓存项（新增、填充、失效）应用到相关性缓存（R1：缓存先更新，再组帧）。
  2. 交给链路层组帧（§4.3）。
  3. 清空行表。
- **帧显式进 `outbox`**（rev.2，MINOR 2）：`commitGroup` 在 `COMMIT` **之前**就把 `grouped` 清掉了（`store.ts` 约 945 行），所以钩子运行时 `outboundGate.held()` 为假，经 `Peer.send` 发出的帧会绕过闸门、跑到本组已扣下的帧前面。链路层因此不走 `send` 的闸门判断，而是显式调用 `outboundGate.defer(...)`，把日志帧**追加到 `outbox` 队尾**，排在本组其他所有帧之后，随后 `onGroupCommitted` 放行（R6）。独立事务（最外层 `transaction()`，此时没有打开的组，`outbox` 为空）在钩子之后立即 `releaseOutbox()`。
- **钩子异常安全**（rev.2，MINOR 2，N28）：钩子整体包在 `try` 里。任何一步抛出：
  - 清空行表；相关性缓存整个作废（下次未命中时从表里重读）。
  - （阶段 2）把每个 `live` 对端设为 `catchup`，并给它入队一帧 `log/append { id, epoch, catchup: true }`，接收方据此从自己的位置分页（§4.3）。这一步也失败，就关闭该链路；重连从位置分页。
  - 已提交的数据不受影响，所以不 fail-stop。
- 发布路径（`publishRecordedEvent`）在阶段 2 **不再向 Host 链路发落盘事件**，只发 live-only 事件（心跳），方法仍是 `thread/events`，不带位置。订阅者、UI、SSE 不变。直连的实时推送照旧走发布路径。

### 3.3 持久的相关性 `thread_hosts`（关 v14 §9 #2；I5、I6、I7、R1；rev.2：I1、MINOR 5、MINOR 6）

```sql
CREATE TABLE thread_hosts (thread_id TEXT NOT NULL, host TEXT NOT NULL, since INTEGER NOT NULL,
  PRIMARY KEY (thread_id, host)) WITHOUT ROWID;
CREATE INDEX thread_hosts_host_since ON thread_hosts(host, since);
```

- **只由 Root 写**，在让该 Host 变得相关的那个事件的**同一个事务**里，`INSERT OR IGNORE`。`since` = 那个事件在 Root 上的 rowid。
- **写入时机**：
  - `order.created` / `order.replaced`：写创建者 Host。
  - 任何带指派的事件（`eventAssignments`）：写每个指派的 `targetHostId`。
  - 任何事件，所在 Thread 有父 Order（`threads.parent_thread_id`/`parent_order_id`）：写父 Order 所在的 Host（I6）。rev.2（MINOR 6）：不再是「第一次解析出 `linkedParent` 时」，因为那只在每个进程里成立；改为每个事件都确保这一行，缓存命中时不发语句，回填覆盖升级前的 Thread。
  - 任何事件：写它的 `origin_host`。
  - **不写本机**（rev.2，MINOR 5）：host 是 Root 自己（名字或 hostId）时跳过。Root 起源的事件占多数，这一条省掉大部分写入。
- **键的规范化**：写入和回填都经 `host_identities` 规范成 hostId；查不到绑定时存名字。相关性判断同时匹配对端的名字和 hostId（I5）。rev.2（MINOR 5）：「是否已有这一行」的检查同样查**两个键**，否则同一 Host 先按名字、绑定后按 hostId 会写两行。
- **缓存**：内存 LRU，上限 4096 个 Thread。缓存未命中时读一次 `thread_hosts`。
  - 写入先查「缓存 ∪ 本事务行表里的新增项」，命中就不发语句。
  - 新增项只在提交钩子第一步并入缓存，回滚随行表丢弃（I7、R1）。
  - **事务内的未命中**（rev.2，I1，N25）：在打开的事务里读到的 `thread_hosts` 包含本事务尚未提交的行，**不得直接填进缓存**。读到的结果作为一个填充项记进行表，提交钩子按顺序应用，回滚时随行表丢弃。事务外的未命中直接填缓存。`deleteThreads` 的缓存清除同样作为失效项记进行表，顺序在它之前的填充之后。
- **阶段 1 就用上它**：Root 实时扇出（`fanOutToChildren`）改读这个缓存，不再读内存 `registry`。这一步在协议 4 下就修掉了 v14 §9 #2：Root 重启后、Agent 注册之前也能送达。
  - rev.2（I1）：扇出在 `publishRecordedEvent` 里运行，而它在 `store.group` 返回之后、组的 `COMMIT`（微任务）之前，所以它读的必须是「缓存 ∪ 本事务行表里的新增项与填充项」。扇出产生的帧由闸门扣到 `COMMIT` 之后，这一点不变。
- **回填**：放在 schema v5 这一级里（§3.6），不做成启动时按 kv 判断的一次性修复。这正是 Round 98/99 留下的「一次性修复收进迁移阶梯」。
  - 来源有三个：`origin_seq_max` 的 `(thread_id, origin_host)`；`event_assignments` 关联到的事件，解析 JSON 取 `targetHostId`；有父 Order 的 Thread，取父 Thread 里该 Order 的创建事件的 `eventHostId ?? host`（rev.2，MINOR 6）。
  - 回填同样跳过本机。回填的行 `since = 0`。子 Host 上也跑这一步，产生的行无害，但不会被读。
- **删除**：`deleteThreads` 在同一个事务里删掉 `thread_hosts` 行，并清掉对应的缓存（M6，经行表，见上）。

### 3.4 应用结果分类与 `seen`（关 C2；I1、I2；rev.2：I3、I5、I6、MINOR 9）

`recordEvent`（经 `writeRecordedEvent`）对 Host 链路的调用返回明确结果，不再静默 `return`：

| 结果 | 含义 | 推进位置 | 进 `seen` |
| --- | --- | --- | --- |
| `stored` | 写进 `events` | 是 | 是（提交后，Round 93 规则不变） |
| `staged` | 写进 `pending_events`（TLS 证据未到；ADR-0009） | 是 | 否 |
| `consumed` | 确定性的合法跳过：已持有、关闭后不允许、`prepareEventDisposition` 判为 skip、缺证据的心跳 | 是 | 已持有的才进 |
| `rejected(code)` | 确定性的拒绝，计入健康指标 `replication.skipped{code}` | 是 | **否** |
| 抛出 | 可重试（分类见下表） | 否 | 否（Round 93 回滚时已删） |

**错误分类**（rev.2，I3，N27）。原则：确定性的校验失败越过；只有「下一次可能成功」的失败才重试；存储层与停机永远不被当作毒事件越过。

| 类别 | 例子 | 结果 | 毒事件越过 |
| --- | --- | --- | --- |
| 校验失败的 `RpcError` | `bad_identity`、`bad_assignment`、`bad_request`、`not_found`、`conflict`、`stale_order`、`unknown_parent`、`closed` …… | `rejected(code)` | 不适用 |
| 缺证据（返回值，不是抛出） | `missingAssignmentEvidence`、`missingClarificationEvidence` 返回的缺项 | `staged` | 不适用 |
| 暂时性的 `RpcError` | `daemon_draining`、`thread_busy`、`unavailable` | 重试 | 永不 |
| 存储与停机 | `SQLITE_BUSY`、`SQLITE_IOERR*`、`stopped` | 重试，健康告警 `replication.stalled{peer}` | 永不 |
| `pending_full` | 暂存表满（`store/pending.ts` 上限 5000） | 见下文 | 永不 |
| 其他异常 | `TypeError`、未分类的 `Error` | 重试 | 同一 eventId 连续 5 次后越过（§4.6） |

- **例子**：TLS 子 Host 起源的 `subthread.closed` 总会被 Root 拒绝（`daemon.ts` 约 5657–5661 行，`bad_identity`）。按旧的「异常都重试」，每一条都会让链路停约 10 s；按本表它立即是 `rejected(bad_identity)`。
- **`stopped`**（rev.2）：今天返回 `skipped`。改为对 Host 链路的调用抛出可重试的 `Stopped`；本地调用仍按跳过处理。
- **抛出点改造**：路径上今天抛普通 `Error` 的确定性失败要改成类型化错误，否则会被当成「其他异常」：`pending event id conflict` → `rejected(event_conflict)`；`pending event journal is full` → `PendingFull`。
- **表驱动测试**：枚举 `writeRecordedEvent` 可达的全部抛出点（`RpcError` 的 code 与类型化错误），每个都必须落在上表的某一类。在这条路径上新加一个 code 而不分类，测试就失败。
- **`pending_full`**（rev.2，关闭 v16 §12 #2）：
  - 子 → Root（Root 是接收方）：重试，**不**按毒事件越过，链路停在这里，直到暂存表排空。只有 TLS 链路暂存；TLS 子 Host 只送本机起源的行，它自己起源的证据按日志顺序早已应用，所以被暂存事件等的证据只会经 Root 自己或别的子 Host 的链路到达，不会和这条停住的链路互相等待（§11）。
  - Root → 子（子 Host 是接收方）：`rejected(pending_full)`，计数并越过。
  - 两个方向都在 `/api/health` 告警 `replication.pending_full`。暂存表永不驱逐。
- **已持有事件的重送无副作用**（rev.2，I6，N22）：身份校验和 `seen` 检查之后、`noteHostSeen` 之前，先用 `store.replication.holds(eventId)`（新增：一条 `events` 主键读）检查。持有就返回 `consumed` 并记进 `seen`：不写任何东西，不更新 meta，不发布。今天 `store/replication.ts` 里没有 `holds`，阶段 1 新加。代价是每个不在 `seen` 里的收到事件多一次主键读，没有写；`perf-p99` 量它。
- **`origin_seq` 冲突**（rev.2，I5）：`(thread_id, origin_host, origin_seq)` 唯一索引冲突、且已有行的 `event_id` 不同，说明某一端断电后重用了序号（§1(g)）。这一行照样存，`origin_seq` 写 NULL（部分唯一索引不覆盖 NULL），计数 `replication.origin_seq_reused`，结果是 `stored`。同一 `event_id` 的冲突就是已持有，由上一条的 `holds` 先挡住。
- **孤儿与 `seen`**（rev.2，MINOR 9）：Round 100 的 `orphanEvents` 集合（§1(a)）在阶段 1 删除，换成更直接的规则：**非创建事件在 Thread 存在之前不进 `seen`**。也就是 `rememberEvent` 挪到 meta 检查之后；Thread 不存在时：
  - TLS 链路：按 ADR-0009 暂存（`staged`）。
  - 明文链路：`rejected(orphan)`。
  - 不变量：`seen` 里只有 `stored` 或已持有的事件（§5 N9）。直连收到的孤儿事件同样不进 `seen`，它之后会经日志送达。
  - 代价：同一孤儿事件经别的链路再到达时，会再做一次 meta 查找和一次拒绝计数，而不是被 `seen` 挡住。这条路径很少走。`fa529d1` 的测试 `orphan-event-redelivery.test.ts` 保留，行为不变。
- `reason` 的其余白名单（v16）：`tombstoned`（§3.5）；`orphan_expired`：Thread 未知，且事件早于本机保留期视界（§3.5）；rowid 冲突不在其中，它走 fail-stop（R11）。
- 证据未到的 `bad_identity` 改为暂存，不再算拒绝（I1）。
- `stagePendingEvent` 是组内 savepoint，暂存与事件同提交（M7）。

### 3.5 墓碑与保留期视界（关 R3；rev.2：C1、MINOR 7、关闭 v16 §12 #3）

**墓碑记的是删除那一刻的位置，不是 Thread id**（rev.2，C1，N26）。v16 原文「墓碑 Thread 的任何事件一律拒绝」会挡掉删除之后的合法事件：Thread 在 Root 上被裁剪（按 Host 的保留期，或手工删除）以后，一个 follow-up 可以重建它，今天这样能工作（§1(f)）。

```sql
CREATE TABLE deleted_threads (thread_id TEXT NOT NULL, origin_host TEXT NOT NULL,
  max_seq INTEGER NOT NULL, deleted_at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, origin_host)) WITHOUT ROWID;
```

- **写入**：`deleteThreads` 在同一个事务里、删 `origin_seq_max` **之前**，把这个 Thread 每个 origin 的 `MAX(max_seq, applied)` 快照进来；另写一行 `origin_host = ''` 只承载 `deleted_at`（没有任何 origin 行的 Thread 也有墓碑）。再次删除时 `max_seq` 取较大值，`deleted_at` 取新值。
- **判定**（收到的事件，Thread 有墓碑时）：
  - 事件带 `originSeq`：`originSeq ≤ snapshot[originHost]` 就 `rejected(tombstoned)`；快照里没有这个 origin 就当 0。
  - 事件不带 `originSeq`（旧数据）：`at ≤ deleted_at` 才拒绝。
  - 其余事件照常存，并按常规规则重建 Thread（非创建事件仍按 §3.4 的孤儿规则处理）。
- **重建后本机的序号从快照之上开始**（rev.2 补充，评审没有提）：`deleteThreads` 删掉了这个 Thread 的 `events`，`nextOriginSeq` 的 `MAX + 1` 会回到 1，而 1 ≤ 快照，重建后本机写的事件会被所有持有墓碑的对端拒绝。所以 `nextOriginSeq`（以及 `importPage` 里的同一逻辑）在 `MAX` 为 0、且这个 Thread 有墓碑时，从 `snapshot[self] + 1` 开始。每个 `(Thread, origin)` 只在第一次追加时多一次主键读。
- **常见路径零语句**：启动时把墓碑的 Thread id 读进内存集合，`deleteThreads` 提交后加入、裁剪后移除。只有集合命中才读 `deleted_threads`。集合大小等于墓碑数（见下）。
- **保留期视界**：`horizon = now − retention.days`；保留期关闭时没有视界。
  - Thread 未知、事件 `at < horizon` 的**非创建**事件：`rejected(orphan_expired)`，**不暂存**。这条规则覆盖升级前被裁剪、没有墓碑的 Thread，所以 `pending_events` 不会被引导时的全量扫描挤满（R3 的本体）。
  - 创建事件不受视界限制。一个创建很早、但仍然活跃的 Thread 新加入时必须能建起来。
  - rev.2（MINOR 7）：接收方在 `log/page` 里带上自己的 `horizon`，发送方跳过 `threads.last_activity < horizon` 的 Thread 的行（包括 `prior`）。升级前被接收方按保留期裁剪的 Thread 因此根本不会被送来，引导不再把它们短暂复活。帧不需要这个判断：帧里的行属于刚有活动的 Thread，它的 `last_activity` 不会早于视界，所以 N5（帧与页选出相同的条目）仍成立。
- **墓碑的保留**（关闭 v16 §12 #3）：保留期开启时，`deleted_at < horizon` 的墓碑随保留期扫描删掉；保留期关闭时墓碑永久保留，没有上限（每行几十字节，加内存集合里每个约 100 B）。墓碑过期以后，旧事件仍可能被送来，但发送方的视界过滤和接收方的 `orphan_expired` 规则挡住其中早于视界的部分。

### 3.6 schema v5（迁移阶梯，阶段 1）

在同一个 `BEGIN IMMEDIATE` 里、拿到锁后重读：

- 建表：`thread_hosts` 及其索引，并完成回填（§3.3，三个来源，跳过本机）。
- 建表：`deleted_threads`（§3.5 的形状）。
- kv：`logId` 没有就生成；`logEpoch` 没有就置 `{ n: 0, run: "" }`。
- **不**删 kv `replicationDirty`、`backfill`（rev.2，I2）：阶段 1 仍是协议 4，启动时读它们（`daemon.ts` 约 779 行）、`markBackfill`/`saveBackfill` 写它们（约 4619–4626 行）。
- `PRAGMA user_version = 5`。

### 3.7 schema v6（迁移阶梯，阶段 2）

- 建表：`log_received(peer TEXT, log_id TEXT, epoch_n INTEGER, epoch_run TEXT, pos INTEGER, PRIMARY KEY(peer, log_id)) WITHOUT ROWID`（rev.2：带纪元，C2）。
- 删 kv `replicationDirty`、`backfill`。读写它们的代码在同一个版本里删掉（§6）。升级时残留的 dirty 集不需要：协议 5 的第一次分页从位置 0 开始（§4.8）。
- `PRAGMA user_version = 6`。

v15 的 `origin_seq_max.known` 列和对应的部分索引改动（I4、R8）**不再需要**（§4.5）。

## 4. 链路层（阶段 2，协议 5）

### 4.1 角色与对端键

- `peerKey`：TLS 链路是对端的 `hostId`，明文链路是对端的 host 名，与 `events.origin_host` 的取值规则相同。
- 每条连接（`Peer` 对象）上，两个方向各有一个状态：
  - 本机作为**发送方**：`catchup | live(sentUpTo)`。
  - 本机作为**接收方**：`idle | paging | live`，另加持久的 `{ epoch, pos }`。
- 状态挂在 `Peer` 对象上。每条新连接两个方向都从 `catchup` / `idle` 开始（I10）。
- 接收方忽略**非当前** `Peer` 的帧和页响应，例如被取代的上行。持久位置按 `(peerKey, logId)` 存。

### 4.2 相关性（一个函数，帧和分页共用；关 R2）

`relevant(peer, row)`：

- **Root → 子**：`thread_hosts` 里有 `(row.threadId, peer)`（名字或 hostId 任一匹配），且 `since ≤ row.rowid`，且 `row.originHost ∉ keys(peer)`（不回送，§9 #7）。
  - 「`since ≤ rowid`」是「按行当时的相关性」：加入点之前的行不进条目，由 §4.5 的 `prior` 恰好送一次。
- **子 → Root，TLS**：`row.originHost ∈ keys(self)`，只送本机起源的行。与今天一致。
- **子 → Root，明文**（R2，**v16 细化**）：`row.originHost ∉ keys(root)`。
  - 也就是说，子 Host 也送它从直连收到的别人起源的行。子 Host 的日志顺序就是它的因果顺序，所以它持有的创建事件一定先于它对这个创建的回复到达 Root。Root 没有暂存也不会收到孤儿。
  - Root 起源的行不回送。
  - 实时帧另外跳过本次提交里 `via = 上行` 的行；分页靠 origin 规则已经排除了大部分这类行，剩下的（别的子 Host 起源、经 Root 转来的行）Root 用 `holds` 一次主键读就跳过（§3.4）。
  - 这只在明文下多占一些带宽，TLS 不变。
- **视界**（rev.2，MINOR 7）：分页另外跳过 `last_activity` 早于接收方 `horizon` 的 Thread（§3.5）。

### 4.3 帧

```
Entry      = { pos, originHost, originSeq, env }        // rev.2：origin 取自列（MINOR 8）
log/append { id, epoch, after, upTo, entries: Entry[], prior?: [{ threadId, entries: Entry[] }], catchup?: true }
thread/events { events: env[] }   // 只有 live-only 事件，不带位置
```

- `id` = 发送方 `logId`，`epoch` = 发送方当前的 `{ n, run }`（rev.2，C2）。
- 条目显式带 `originHost`/`originSeq`（rev.2，MINOR 8）：`importPage` 导入的行，JSON 里没有这两个字段（`store.ts` 约 1497 行由列补上），只发 JSON 会丢掉位置。接收方以条目里的值为准。
- 提交钩子对每个处于 `live` 的对端，从行表里按 `relevant` 选出条目，经 `outboundGate.defer` 入队（§3.2）一帧 `after = sentUpTo`、`upTo = 本次提交行表里最后一个 rowid`，然后 `sentUpTo = upTo`。
  - `upTo` 覆盖整次提交，包括被过滤掉的行。
  - 一次提交对某个对端选出 0 条、也没有 `prior` 时，**不发帧**，`sentUpTo` 也不动。接收方的位置停在旧值，下一帧的 `after` 仍然等于它。
- **字节上限**：条目超过 1 MiB 就拆成多帧，`after`/`upTo` 首尾相接（R9）。每帧至少一个条目（M1）。
- **`catchup: true`**（rev.2）：没有条目，只表示「发送方已把你切到 `catchup`」。接收方无论 `after` 是否匹配都进入 `paging`，从自己的位置开始。用于 `prior` 超过 1 MiB（§4.5）和提交钩子异常（§3.2）。
- live-only 事件单独成帧，用 `thread/events`，不带位置。接收方总是应用它们，不影响位置（M5、§9 #9）。

### 4.4 分页追赶（接收方驱动）

```
log/page { id?, epoch?, after, horizon?, priorCursor? }
  →  { id, epoch, mismatch?: true, after, upTo, entries: Entry[], prior?, priorCursor?, done }
```

**日志身份**（rev.2，C2，N23）。v16 原文的页响应不带身份：发送方的库被替换（新 `logId`）或从备份恢复（纪元回退）以后，接收方拿旧位置去问，新日志里 ≤ 旧位置的行全被当作重复丢掉。

- 接收方每个 `(peerKey, logId)` 存 `{ epoch: { n, run }, pos }`，请求时带上它最近一次用过的 `id`、`epoch` 和 `after = pos`（第一次连这个对端时三者都不带，`after = 0`）。
- **发送方**：请求的 `id` 与自己的 `logId` 相同，且请求的纪元与自己的当前纪元**相容**（`n < 自己的 n`，或 `n` 相等且 `run` 相同），才扫描。否则不扫描，直接回 `{ id, epoch, mismatch: true, entries: [], upTo: after, done: false }`。
- **接收方**收到任何页响应或帧，先比身份：
  - `id` 不同：按新的 `(peerKey, id)` 找位置；没有就是 0（这就是 §4.8 的引导）。
  - `id` 相同，`n` 更小，或 `n` 相等而 `run` 不同：**把位置重置为 0**，记下新纪元。
  - `id` 相同，`n` 更大：位置不动，记下新纪元（正常重启；旧纪元的 rowid 都小于新纪元的）。
  - 身份有变化或 `mismatch: true`：不应用这一页，用新的身份和位置立即重新请求。
- 重置与新纪元和位置一起，经 §4.7 持久化。崩溃在落盘之前，重启后比较的仍是旧纪元，会再重置一次，结果相同。

**发送方**：

- **处理函数同步回响应**（rev.2，MINOR 1）：今天 `Peer.receive` 对请求是 `await run()` 之后才 `respond`（`protocol/src/peer.ts` 133 行），中间隔着微任务，组提交的微任务可能插进来，先发出一帧日志帧。所以 `Peer` 新增 `handleSync(method, (params, peer, reply) => void)`：`receive` 不 `await`，处理函数在切换状态的同一个同步步骤里调用 `reply(result)`，`reply` 直接 `respond`。
- 处理函数开头断言 `!store.inTransaction`，不成立就 `setImmediate` 推迟，推迟后的回调再检查一次。这样它只读已提交的行，整个处理过程只读、不开组；`reply` 发生时没有打开的组，闸门不扣它。
- 收到请求即把该对端的发送状态设为 `catchup`：之后的提交不再给它发日志帧。
- 扫描分两步（R10）：
  1. `SELECT rowid, thread_id, origin_host, origin_seq FROM events WHERE rowid > ? ORDER BY rowid LIMIT 501`（rev.2，MINOR 3：多读一行判断 `done`）。
  2. 对前 500 行里相关的行再按 rowid 读 `json`。相关性另外按视界过滤（§4.2）。
- `upTo = max(after, 扫过的最后一个 rowid)`（rev.2，MINOR 3：空扫描时 `upTo = after`，不会回退）。被过滤的行也算扫过。字节超过 1 MiB 就截断，`upTo` 取最后一个放进页里的条目的 rowid，每页至少一个条目。
- `done` = 第一步返回的行数 ≤ 500 且没有截断。
- `prior`：`thread_hosts` 里 `host ∈ keys(peer)` 且 `since ∈ (after, upTo]` 的 Thread（走 `thread_hosts_host_since` 索引）。超过 1 MiB 的按 §4.5 分块。
- **切到实时**：回答 `done: true` 时，在**同一个同步步骤**里把发送状态设为 `live(sentUpTo = upTo)`，再 `reply()`。
  - 此时没有打开的组，所以 `outbox` 是空的。
  - `reply()` 先冲掉的批里只可能有 live-only 帧，因为状态是 `catchup` 时不产生日志帧。
  - 之后的日志帧产生于之后的提交，在线路上一定排在响应之后。

**接收方**（**v16 改**：去掉帧缓存，关 I3、R12）：

- **页响应在消息处理函数里同步应用**，不经 promise 续延。`Peer.request` 增加同步响应回调：`receive` 收到响应时直接调用它，而不是 `resolve` 一个 promise。这样页响应与之后的日志帧按线路顺序处理。
  - v15 I3 的根因是：promise 在微任务里解析，而 `ws` 可能在同一个宏任务里连续派发多条消息。
- **`paging` 状态下丢弃所有 `log/append`**，不缓存。丢掉的帧都是发送方处理页请求之前发出的，它们的行 ≤ 页扫描开始时的已提交末尾，必定被这次或后续的页覆盖。
- 整页在一个同步步骤里应用，然后把内存位置推进到 `upTo`。
- `done` 为 false 就立即请求下一页；为 true 就进入 `live`。
- 请求失败（超时、断开）：位置不动。链路在线时由 2 s 定时器重试，每个对端至多一个在途请求（I9）。

**时机**：TLS 在 `host/ready` 之后，明文在 hello 完成之后，两端各自作为接收方发起第一次 `log/page`。

### 4.5 加入点之前的历史随帧送达（关 I4；**v16 改**，替代 `joined` 摘要与 `known` 列；rev.2：I7、关闭 v16 §12 #1）

- 一个 Thread 在 `(after, upTo]` 里对某对端变得相关（`thread_hosts.since` 落在这个区间），这一帧或这一页就带上 `prior`：该 Thread 中 `rowid < since`、且 origin 不是该对端的全部行，按 `seq` 顺序。
  - 帧的情形用行表里的新增项判断；页的情形用 `thread_hosts_host_since` 索引。
- 接收方**先应用 `prior`，再应用 `entries`**。
- **补洞义务是持久的，却不需要新状态**：`prior` 应用完成之前，位置不会越过 `since`。中途可重试失败、断开或崩溃，都会从旧位置重新分页；`since` 仍在区间里，`prior` 就会再送一次。已经应用过的 `prior` 行由 `holds` 一次主键读跳过（§3.4）。
- **`prior` 失败**（rev.2，I7）：`prior` 的行 rowid < `since`，大多小于 `after`，「推进到上一条的 `pos`」对它没有意义。所以 `prior` 里任何可重试失败都让位置**停在 `after`**，整帧（或整页）按 §4.6 稍后重来。毒事件按 eventId 记，不按位置记（§4.6），所以 `prior` 里的毒事件同样能越过。
- **大小**（rev.2，关闭 v16 §12 #1）：不给 Thread 设大小上限，`prior` 自己分块。
  - **帧**：一个 Thread 的 `prior` 超过 1 MiB，发送方不发这一帧，把该对端切到 `catchup`，入队一帧 `log/append { id, epoch, catchup: true }`。接收方转去分页。
  - **页**：扫描遇到一个 `prior` 超过剩余预算的加入点 `since` 时，这一页在它之前截断：`entries` 只含 rowid < `since` 的行，`upTo = since − 1`，`prior` 带这个 Thread 的一块（≤ 1 MiB，至少一行），`priorCursor = { threadId, seq }` 指向这块的最后一行，`done = false`。
  - 接收方应用这一块，位置推进到 `since − 1`（不越过 `since`），带着 `priorCursor` 请求下一页。发送方从游标之后接着送这个 Thread 的 `prior`；送完最后一块，就照常继续扫描 `(since − 1, …]`，这时 `since` 落在区间里，但 `priorCursor` 表明这个 Thread 的 `prior` 已经送完，不再重送。
  - `priorCursor` 只在内存里。断开或崩溃后位置停在 `since − 1`，`prior` 从头再送，已持有的行由 `holds` 跳过。
  - 所以 `ws` 的 `maxPayload`（默认 100 MiB）不再是限制：任何一帧、一页都不超过约 2 MiB。
- 所以不需要 `origin_seq_max.known`、`joined` 摘要，也不需要 `pullThread`。

### 4.6 应用与位置推进（rev.2：I3、I7）

- **go-back-N**：`live` 状态下，身份（`id`、`epoch`）与 `after` 都等于自己的位置才应用。
  - `upTo ≤ pos`：重复帧，忽略。
  - `catchup: true`、有缺口，或身份不同：丢弃整帧，进入 `paging`，从 `pos` 开始（身份不同时先按 §4.4 处理）。
- **逐条应用**，结果按 §3.4 分类。
  - `entries` 里的可重试失败：停在这一条之前，位置推进到上一条的 `pos`（条目都带 `pos`，所以能精确定位）；2 s 后从这里分页。
  - `prior` 里的可重试失败：位置停在 `after`（§4.5）。
- **毒事件按 eventId 记**（rev.2，I7）：内存里一个 `eventId → 失败次数` 表和一个跳过集合。只有「其他异常」类（§3.4 的表）计数；同一 eventId 连续 5 次失败，就进跳过集合，之后再送来时不调用 `recordEvent`，直接按 `rejected(poison)` 越过。重启清空，最多再试 5 次。M4 的代价（毒事件让链路停约 10 s）不变。
  - `SQLITE_BUSY`、I/O、`stopped`、暂时性 `RpcError`、子 → Root 的 `pending_full` **永不**进跳过集合（rev.2，I3）。它们让链路停住重试，由健康告警暴露。
- 全部条目处理完，位置推进到 `upTo`。被过滤或越过的位置也算推进（§9 #17）。推进与应用在同一个同步步骤里完成。
- 越过（`rejected`、`consumed`）且带 `originSeq` 的事件调用 `replication.advance`，让 `lag()` 只在真缺口时非零。这种情况少，写入可以忽略。

### 4.7 位置的持久化：搭下一个事务（**v16 改**，替代 2 s 独立写）

- 内存位置或纪元有变化、且距上次写入 ≥ 2 s 时，在**下一个最外层 `BEGIN` 之后**写一行 `log_received`（`epoch_n`、`epoch_run`、`pos` 一起），做法与 Round 93 的导出水位 `flushMirrorCursor` 一样。`stop()` 时再写一次。
- **为什么安全**：最外层 `BEGIN` 时没有打开的事务。此刻内存位置覆盖的事件，要么已经提交，要么不写盘（`rejected`、`consumed`）。组提交失败是 fail-stop。所以磁盘上的位置只可能落后于已提交的事件，不会超前（v15 §9 #4）。纪元重置时位置变成 0，只会更落后。
- 崩溃后从较旧的位置重拉。已持有的事件由 `holds` 跳过，不写任何东西（§3.4，N22）；暂存的事件 `stage` 幂等。
- **代价**：每个对端每 2 s 至多一行，不多一次提交；空闲时零写。

### 4.8 引导 = 位置 0（关 C4；**v16 改**：没有特殊路径）

- 没有 `(peerKey, logId)` 的位置，就当作 0。这覆盖协议 5 升级、换库（`logId` 变了）、新 Host 和明文转 TLS（`peerKey` 变了）。rev.2：从备份恢复的库（纪元回退或同号不同 `run`）同样重置为 0（§4.4）。
- 从 0 开始按相关性全量分页。接收方用 `holds` 跳过已持有的行，只读不写。墓碑、视界和发送方的视界过滤（§3.5）防止复活和暂存表被挤满。
- 每个 `(peerKey, logId, 纪元重置)` 只发生一次。

### 4.9 残余空洞与指标

- 日志自己能闭合缺口，所以**不再有拉补路径**。剩下的空洞只来自 `rejected`，而它们按定义拉了也补不上。
- `/api/health` 可见：
  - `replication.lag`（`lag()` 降为健康指标）。
  - 计数器：`replication.skipped{code}`、`replication.origin_seq_reused`。
  - 告警：`replication.stalled{peer}`（链路因可重试失败停住）、`replication.pending_full`。
- 空闲时复制没有定时器工作。只有一个 2 s 定时器：链路在线、处于 `paging`、且没有在途请求时，才重发页请求。

### 4.10 直连与离线

- 直连仍是 live-only 的尽力推送，不进日志，也不做追赶。
- **行为变化**：Root 离线期间，子 Host 不再从直连拉补（今天 `replicationPeer()` 会退到 `linkTable.firstOpen()`）。直连上丢掉的推送，等 Root 回来后由日志送达。
- `deliverReportToRoot`：Root 离线时照常抛 `report_pending`，但不再打 dirty 标记。重连后日志送达。

### 4.11 协议 5

- `PROTOCOL_VERSION = 5`；README 加「Upgrading to protocol 5」。所有 TUI 会话要再重启一次。
- 新增 `log/page`、`log/append`；`Peer` 新增 `handleSync` 和同步响应回调（§4.4）。
- 删除 `thread/replication-state`、`thread/replication-hint`、`thread/replication-dirty`、`thread/events-since`。
- `thread/events` 只用于 live-only 事件。
- 客户端（Customer、UI、SSE）帧不变，只改版本号。

## 5. 不变量（每条都有对应的测试）

| # | 不变量 | 测试 |
| --- | --- | --- |
| N1 | 本次运行插入的每个 `events` 行的 rowid，大于此前任何一次运行可能发出过的 rowid，包括随 WAL 尾丢掉的 | `log-epoch.test.ts`：模拟丢尾。rev.2（MINOR 10）：在 `openLog()` 的纪元提交**之后**复制库文件**和 `-wal`**，再插入若干行，然后用副本替换并重开 → 新 rowid 大于丢掉的那些；连续两次「断电」 |
| N2 | 所有写 `events` 的路径都经同一个插入辅助函数，显式写 rowid，并进行表 | 同上：`appendEvent`、`importPage` 各插一行，rowid ≥ 基数；源码里 `INSERT INTO events` 只出现一次 |
| N3 | 提交钩子收到的行表恰好等于本次提交的行：savepoint 回滚、提交失败、整事务丢失之后，不含任何未提交的行 | `commit-journal.test.ts` |
| N4 | 日志帧只在 `COMMIT` 之后离开进程，并排在同组其他帧之后 | `commit-journal.test.ts`（闸门顺序；钩子运行时 `grouped` 已清，帧仍经 `defer` 排在队尾） |
| N5 | 对同一对端、同一 rowid 区间，帧选出的条目与 `log/page` 选出的条目相同 | `log-relevance.test.ts` |
| N6 | 对 `live` 对端，每个已提交的相关行恰好出现在一帧里；连续帧满足 `after(k+1) = upTo(k)` | `log-link.test.ts`：发布顺序与 rowid 顺序不同（`order.replaced` 与它触发的取消）；追加后未发布的替换；本地 `rootOnline` 仍为 false 时对端已 `live` |
| N7 | 磁盘上的接收方位置永远 ≤ 已提交（或确定越过）的事件 | `log-crash.test.ts`：位置落后于已提交事件时重启，重拉，不重复写 |
| N8 | 位置只在 `stored`/`staged`/`consumed`/`rejected` 之后推进；可重试失败不推进；`prior` 失败停在 `after`；只有「其他异常」类按 eventId 连续 5 次后越过 | `replication-lost-push.test.ts`（改写） |
| N9 | `seen` 只含 `stored` 或已持有的事件；孤儿、拒绝、暂存的事件都不在其中；`orphanEvents` 已删除 | `causal-reorder.test.ts` 加明文版：跨两个子 Host，回复先于创建；`orphan-event-redelivery.test.ts` 保留 |
| N10 | `paging` 时丢弃所有 `log/append`；页响应按线路顺序同步应用；`done` 页与之后的实时帧在同一次冲刷里也不丢不重 | `log-link.test.ts`（含：页请求处理期间有组提交的微任务排队） |
| N11 | 在 `(after, upTo]` 里加入的 Thread，位置越过 `since` 之前，它的完整历史已经应用；`prior` 超过 1 MiB 时分块，位置停在 `since − 1` | `log-join.test.ts`：已有 Thread 新指派到某子 Host；中途断开；3 MiB 的 `prior` |
| N12 | 不回送：Root 从不把子 Host 起源的行发回给它；明文子 Host 不发 Root 起源的行 | `log-relevance.test.ts` |
| N13 | `deleteThreads` 同一事务写墓碑快照（在删 `origin_seq_max` 之前）、删 `thread_hosts` 并清缓存；墓碑随视界裁剪 | `log-tombstone.test.ts` |
| N14 | 未知 Thread 中早于视界的非创建事件是 `rejected(orphan_expired)`；发送方跳过 `last_activity` 早于接收方视界的 Thread；引导不增长 `pending_events` | `log-bootstrap.test.ts`：协议 5 升级时有子 Host 停机期间的写入，且子 Host 没有 Root 起源的事件；接收方在升级前裁剪过的 Thread 不复活 |
| N15 | 空闲 10 s：零帧（心跳除外）、零写 | `replication-idle.test.ts`（改写） |
| N16 | 每条新连接从 `catchup`/`idle` 开始；非当前 `Peer` 的帧与页被忽略 | `uplink-superseded.test.ts`（改写） |
| N17 | 每个对端至多一个在途页请求；链路在线时，超时的页请求由定时器重试 | `log-link.test.ts` |
| N18 | `log_received` 每个对端每 2 s 至多一次写入，只搭现有事务，`stop()` 除外 | `log-crash.test.ts` 计语句 |
| N19 | `logId` 变化（换库）触发从 0 引导，不丢不重 | `log-bootstrap.test.ts` |
| N20 | 稳态下 `lag()` 为空；`replication.skipped` 按 code 计数 | `log-link.test.ts` |
| N21 | 相关性来自持久数据：Root 重启后、Agent 注册前，子 Host 仍收到指派给它的事件 | `log-relevance.test.ts`（阶段 1 下以扇出验证） |
| N22 | 已持有事件的重送无副作用：`holds` 命中就返回 `consumed`，只发这一条读语句，不写、不改 meta、不发布 | `held-redelivery.test.ts`：重启后（`seen` 为空）重送已持有的旧事件，计语句；`lastActivityAt` 不变 |
| N23 | 页响应和帧都带日志身份；`logId` 不同、纪元号更小、或同号不同 `run` 时，接收方把位置重置为 0 再请求，不按旧位置丢行 | `log-identity.test.ts`：换库；用纪元提交之前的备份恢复发送方（同号不同 `run`）；用更早的备份恢复（纪元号更小） |
| N24 | 只有调用过 `openLog()` 的 Store 能插入事件，否则插入抛出；只有持写租约的守护进程调用它；`n ≥ 2^17` 时 fail-stop | 并入 N2 的 `log-epoch.test.ts`：未 `openLog` 的 Store 插入抛出；Supervisor 自带 Store 不改 `logEpoch`；注入 `n = 2^17 − 1` |
| N25 | 事务内的相关性缓存未命中不会把未提交的 `thread_hosts` 行留在缓存里；阶段 1 扇出在 `COMMIT` 之前读到本事务的新增项 | `commit-journal.test.ts`：事务内新增后未命中读取再回滚，缓存不含该行；同组内指派后立即扇出 |
| N26 | 墓碑只拒绝删除时已存在的事件：`originSeq ≤ 快照` 或（无 `originSeq` 时）`at ≤ deleted_at`；更新的事件照常存并重建 Thread；重建后本机的序号从快照之上开始 | `log-tombstone.test.ts`：Root 裁剪后的 follow-up 重建 Thread，子 Host 收到；删除前的旧事件被拒；重建后的 Root 事件不被持有墓碑的对端拒绝 |
| N27 | 校验失败的 `RpcError` 都是 `rejected(code)`；缺证据是 `staged`；只有非校验失败重试；`SQLITE_BUSY`、I/O、`stopped` 永不按毒事件越过 | `record-classify.test.ts`：表驱动，枚举 `writeRecordedEvent` 可达的全部抛出点；TLS 子 Host 的 `subthread.closed` 立即被拒、不停链路 |
| N28 | 提交钩子抛出时，行表被清空、缓存作废，（阶段 2）每个 `live` 对端转入 `catchup` 并收到 `catchup` 帧；之后不丢不重 | `commit-journal.test.ts`、`log-link.test.ts`：注入钩子异常 |

## 6. 删除清单

| 删除 | 阶段 | 由什么代替 |
| --- | --- | --- |
| `orphanEvents`、`rememberOrphan` 及其在 `writeRecordedEvent` 里的分支（Round 100 `fa529d1`） | 1 | 孤儿不进 `seen`（§3.4） |
| `deleteThreads` 里的 `clampTo` 钳制 | 1 | 单调 rowid |
| `fanOutToChildren` 的 `registry` 查找 | 1 | `thread_hosts` 缓存 |
| dirty 集：`backfill`、`markBackfill`（4 处）、`saveBackfill`；kv `replicationDirty`/`backfill`（schema v6 删键）及启动时读取它们的代码 | 2 | 子 → Root 日志从 Root 的位置续传 |
| `retryReplication`、`flushBackfill`（dirty 遍、`pullLagged` 遍、`askAhead` 遍）、`pullReplication` | 2 | 接收方驱动的分页 |
| `replication.ts` 整个文件：`Replication`、`pullThreads`、`pullThread`、按时间 k 路归并、`askAhead`、`pullLagged`、`persistentLag`、`PullSource` | 2 | 日志按发送方顺序送达，`prior` 补加入点之前的历史 |
| `store/replication.ts` 中的 `eventsSince`、`recentThreads`、`originsOf(Many)`、`appliedOf`、`reachedOf` | 2 | 保留 `position`、`advance`、`lag`（作指标），以及阶段 1 新增的 `holds` |
| `thread/replication-state` 处理函数（含反向拉取）、`Methods.replicationState` | 2 | 位置由接收方持有 |
| `thread/replication-hint`、`replicationHints`、`sendReplicationHints`、`replicationTouched` | 2 | 帧带 `after`，缺口由 go-back-N 发现 |
| `pullFromChild`、`pullFromChildren`、子 Host 的 `thread/replication-dirty`、`childPullSource`、`childForOrigin` | 2 | Root 作为接收方从子 Host 分页追赶 |
| `thread/events-since`、`eventsSincePage`、`replicationPeer` | 2 | 同上 |
| `onHostEvents` 的「单个失败只记日志」 | 2 | §3.4 的分类 + §4.6 |
| 发布路径向 Host 链路发落盘事件 | 2 | 提交钩子组帧 |
| `deliverReportToRoot` 与直连 relay 投递里的 `markBackfill` | 2 | 日志 |

保留：`pending_events` 因果暂存（ADR-0009）、`order/relay`（证明仍带创建事件）、`origin_seq_max` 及其触发器、直连实时推送。

**代码量估计**（以实现后的 diff 为准）：
- 删除：`replication.ts` 229 行，`daemon.ts` 约 280 行，`store/replication.ts` 约 60 行，合计约 570 行。
- 新增：存储层约 270 行（rev.2 多了墓碑快照、错误分类、`holds`、`openLog`），链路层约 300 行（身份、`prior` 分块、`handleSync`），合计约 570 行。
- 净变化约为零。按 #319 的优先级，代码量不是这一设计的理由；理由是从三层补丁变成一套机制（§8.3）。

## 7. 前两次评审的追溯（v15 → v16）

### 7.1 CRITICAL → 关闭它的章节

| # | 问题 | 由哪里关闭 |
| --- | --- | --- |
| C1 | 帧来自发布调用而不是日志，`(after, upTo]` 里有从未发出的行 | §3.2（提交行表 + 提交钩子组帧，发布路径不再发落盘事件）；N3、N6 |
| C2 | 明文 Root 静默丢弃先于创建到达的回复，却推进了位置 | §4.2 明文子 → Root 送全部非 Root 起源的行（因果顺序）；§3.4 孤儿是 `rejected(orphan)`、不进 `seen`；§4.5 Root → 子 的 `prior`；N9 |
| C3 | 发送方断电后 `MAX(rowid)+1` 重用已发出的 rowid | §3.1 每次打开日志用 FULL 提交开新纪元；N1 |
| C4 | 引导时间窗与「从末尾开始」丢数据 | §4.8 没有位置即 0，全量分页；§3.5 防复活与防挤满；N14、N19 |
| R1 | 缓存在提交后才加入，组帧时漏掉新相关行 | §3.2 钩子第一步先并入缓存再组帧；§3.3 新增项随行表回滚；N5、N21 |
| R2 | 明文暂存做不到（`validate` 要求 `eventHostId`） | §4.2：明文不暂存，靠子 Host 的因果顺序；§3.4 |
| R3 | 全量扫描重送被裁剪的 Thread，挤满 `pending_events` | §3.5 墓碑 + 视界规则（早于视界的孤儿不暂存）；N13、N14 |
| R4 | 干净关停标记与 rowid 跳跃在 NORMAL 下不持久 | §3.1：不再有标记，纪元由 FULL 提交持久化，连续断电也成立；N1 |

### 7.2 IMPORTANT / MINOR

- I1 → §3.4（白名单错误码）。I2 → §3.4（明确结果）。
- I3 → §4.4（同步页响应 + `paging` 丢弃）。I4 → §4.5（`prior`）。
- I5、I6、I7 → §3.3。I8 → §3.1。I9 → §4.4。I10 → §4.1。
- M1 → §4.3、§4.4。M2 → §3.1。M3 → §8.2 的成本表。M4 → §4.6。M5 → §4.3。M6 → §6、§3.3、§3.1。M7 → §3.4。
- R5 → §3.2。R6 → §3.2。R7 → §3.2。R8 → 不再适用（§4.5 去掉了 `known` 列）。R9 → §4.3。R10 → §4.4。R11 → §3.1、§3.4。R12 → 不再适用（§4.4 去掉了帧缓存）。

### 7.3 v16 相对 v15 处置的改动

1. **C3/R4**：干净标记 + `floor += 2^32` → 每次启动无条件开新纪元（§3.1）。少一个标记、少一个 `stop()` 写、少一个 kv，并且不再依赖「上次是否干净」的判断。
2. **I3/R12**：接收方帧缓存（上限 256）→ 同步页响应 + `paging` 时丢弃（§4.4）。正确性依据是发送方在收到页请求时就切到 `catchup`。
3. **I4/R8**：`joined` 摘要 + `known` 列 + 部分索引改谓词 + `pullThread` → 帧和页带 `prior`，补洞义务由位置本身承载（§4.5）。`origin_seq_max` 不动；整个拉补路径可以删掉。
4. **C4**：`after: null` + 特殊引导 → 位置缺省为 0（§4.8）。
5. **位置落盘**：2 s 独立写 → 搭下一个事务的 `BEGIN`（§4.7）。少一次提交，安全性论证相同。
6. **R2 细化 / R3 补全**：明文子 Host 按「非 Root 起源」过滤，而不是「全部行」（§4.2）；为没有墓碑的升级前裁剪加了视界规则（§3.5）。

另外新发现并纳入一个现存缺陷：`seen` 在 `!meta` 丢弃之前就已写入（§3.4，N9）。

第三次评审的处置见 §13。

## 8. 备选方案与推荐

### 8.1 方案

**A. v16 日志传送（本文）。**

**B. 按 Thread 的版本向量 + 反熵摘要。**
- 保留每个 `(Thread, origin)` 的 `origin_seq` 与 `origin_seq_max`（今天已有）。推送照旧，相关性同样改读 `thread_hosts`。
- 把 dirty、`askAhead`、提示这些启发式，换成**完整的反熵**：每条链路两端各在内存里维护 256 桶摘要，桶值 = 该桶内相关 Thread 的 `H(threadId, [(origin, reached)])` 的异或，每次提交增量更新。
- 摘要变化时交换。桶不一致、且跨两轮仍不一致，就交换桶内 Thread 的向量，再按 `(Thread, origin)` 用 `thread/events-since` 拉取，按时间 k 路归并。

**C. 保留 L10-lite，加定点修复（协议 4 不变）。**
- 扇出改读 `thread_hosts`。
- 修 `seen` 先于 `!meta` 的缺陷。
- `onHostEvents` 按 §3.4 分类，可重试失败打 dirty 标记。
- 重连时 `askAhead` 改为按 `thread_hosts` 分页比较全部相关 Thread，而不是最近的 500 个。

（**D. 发送方出站队列 + 确认**，即每事件每对端一行 outbox，确认后删除：每次提交多 2×对端数条写，直接违反性能优先，不展开。）

### 8.2 比较

| 维度 | A 日志传送 | B 版本向量 + 反熵 | C L10-lite + 修复 |
| --- | --- | --- | --- |
| 不丢事件 | 可证明：位置只落后不超前（N7），缺口在帧到达时发现（N6），加入点前的历史由位置承载（N11），换库与恢复由身份识别（N23） | 可证明（摘要完整），但修复延迟 ≥ 两个交换周期；要求两端对「相关集合」的定义完全一致，否则某个桶永远不收敛 | 不可证明：只对比较过的 Thread 成立；补丁层每轮都在加新情况 |
| 因果顺序 | 发送方 rowid 顺序就是因果顺序；明文 Root 也不会收到孤儿 | 只在单个 Thread 内按时间归并；明文下依赖时钟，有孤儿就丢 | 同 B（今天的行为） |
| 崩溃安全 | 需要纪元（§3.1）；接收方位置搭事务 | 最强：位置由数据推出，不需要纪元 | 同 B |
| 引导 | 位置 0 全量分页，一次 | 天然：摘要不一致就下钻 | 有界集合之外的 Thread 靠运气 |
| 协议 / schema | 协议 5；schema v5（`thread_hosts`、墓碑）+ v6（`log_received`） | 协议 5（删 3 个方法，加摘要）；schema v5 加 `thread_hosts`、墓碑 | 协议 4 不变（不用再重启 TUI）；schema v5 加 `thread_hosts` |
| 代码 | 删约 570，加约 570；一套机制 | 删约 250（dirty、提示、比对），加约 300（摘要、桶下钻）；保留 `Replication` 229 行 | 加约 100，删约 0；三层补丁全部保留 |
| 每次提交的页数 | 发送方 +0 条语句；Root 每个 `(Thread, 非本机 Host)` 只写一次 `thread_hosts`；rowid varint 每个索引条目多 3–4 字节；接收方每对端每 2 s 至多 1 行；赛跑拉取的 `advance` 写消失 | 与今天相同，减去赛跑拉取 | 与今天相同（赛跑拉取仍在） |
| 实时帧 | 每次提交每对端一帧（与今天相同），帧头多约 100 B（身份 + origin 列） | 同今天 | 同今天 |
| 空闲 | 零帧、零写、零查询 | 零（摘要不变就不发），但流量下摘要持续变化，每周期都有交换 | 有活动的周期：每个子 Host 每 2 s 一次提示帧 + 一次比对请求；Root 每个 Thread 2 条查询 |
| 追赶（长时间断开） | 按 rowid 顺序扫，每页 500 行一个往返；已持有的行每行一次主键读 | 桶下钻，然后每个 `(Thread, origin)` 一个往返，`pullThreads` 逐个 Thread 串行 | 同 B，另加 dirty 遍 |
| 主线程（Root 的瓶颈） | 提交钩子在内存行表上过滤；页扫描只在追赶时发生；每个收到的新事件多一次 `holds` 主键读 | 每事件每对端一次哈希更新 | 每 2 s 每子 Host 最多约 2000 条查询 |

### 8.3 推荐：A（v16 日志传送）

按 #319 的优先级逐条说：

1. **性能**：只有 A 同时做到发送方每次提交零额外语句、空闲零流量、追赶是顺序扫描。C 在 Root 最忙的主线程上留着每 2 s 的逐 Thread 查询。B 的追赶是逐 Thread 往返，长时间断开后最慢。
2. **技术债**：A 删掉整个补丁层和 `Replication` 类，两个方向一套代码。B 删一半、换上另一套状态（摘要和桶下钻，外加一个「跨两轮」的去抖）。C 一点不删。
3. **算法**：A 的正确性来自两点：日志按发送方顺序，位置由接收方持有。不变量可以逐条写出并测试（§5）。B 的跨 origin 因果顺序依赖时钟。
4. **可维护性 / 代码量**：A 净变化约为零，但只剩一套机制；B 约净增 50 行；C 净增约 100 行。

**A 的风险**集中在两处：存储层的纪元与行表，以及链路层的状态机。三次评审的 10 个 CRITICAL 都出在这两处，或出在它们与既有行为（删除后重建、换库）的接缝上。rev.2 对第三次评审的两个 CRITICAL 仍然是收窄机制：墓碑从「按 Thread 一律拒绝」收窄为「按删除时的位置拒绝」；身份是每帧多两个字段，不是新状态机。并且**先交付存储层**。

**退路**：阶段 1 的内容（`thread_hosts` 扇出、§3.4 分类与 `seen` 修复、`holds`、墓碑、纪元、行表）恰好也是 C 需要的修复。如果下一次评审在链路层仍出现收敛不了的 CRITICAL，就停在阶段 1，按 C 补上重连时的全量 `askAhead`，协议不变。阶段 1 因此是无悔的一步。

**B 在什么条件下会更好**：如果多 Host 拓扑变成多个对等写者（不再只有 Root 中转），按链路的日志就不再自然。那时应改用 B。今天的拓扑是星形加 live-only 直连，A 更合适。

## 9. 分阶段交付（存储层先行）

**阶段 1：存储层**（协议 4，schema v5）。单独 spec 评审、单独合并、单独上线：

1. `openLog()` 与纪元 rowid（§3.1）、统一的事件插入辅助函数；只有守护进程在写租约之后调用 `openLog()`；镜像滞后的纪元修正；删 `clampTo`。
2. 提交行表 + `onCommitted` 钩子（§3.2），异常安全。阶段 1 只用它更新相关性缓存，不组帧。
3. `thread_hosts` + 迁移阶梯回填（三个来源，跳过本机）+ 缓存（事务内未命中经行表填充）；`fanOutToChildren` 改读「缓存 ∪ 行表」（§3.3）。
4. `recordEvent` 的类型化结果、错误分类与抛出点改造、`holds` 预检、`origin_seq` 冲突存 NULL、孤儿不进 `seen` 并删 `orphanEvents`；`onHostEvents` 按结果记日志和计数（§3.4）。
5. 墓碑快照 + 重建时的序号下限 + 视界规则（§3.5）。在协议 4 下，它们同样阻止拉取复活已删除的 Thread，并且不挡删除后的 follow-up。
6. schema v5（§3.6）。kv `replicationDirty`/`backfill` 保留。

阶段 1 的门禁：

- 测试 N1–N4、N9、N13、N14（墓碑与视界部分）、N21、N22、N24、N25、N26、N27（分类表与 `subthread.closed`）、N28（行表与缓存部分）。
- schema v4 → v5 迁移：在 v4 库上回填 `thread_hosts`（含父 Order 来源），kv `replicationDirty` 仍在。
- `perf-p99 --pages` 480 单，与 main 交错：平均每提交页数不高于基线（Round 99：19.13；实现前按 Round 100 的 main 重测）的 +1%。这个门禁包含 rowid varint 变长和 `thread_hosts` 写入（关闭 v16 §12 #4 的取舍：门禁不放宽）。
- 全量测试。

**阶段 2：链路层**（协议 5，schema v6）。前提是阶段 1 已合并、对 rev.2 的独立评审 0 CRITICAL：

1. `log/page`、`log/append`、日志身份、发送方与接收方状态机、`handleSync` 与同步页响应（§4.1–§4.4）。
2. `prior` 与分块（§4.5）、位置推进与按 eventId 的毒事件（§4.6）、持久化（§4.7）、引导（§4.8）。
3. 发布路径停止向 Host 链路发落盘事件。
4. 按 §6 删除阶段 2 的部分，**与 1–3 同一个版本发布、分开提交**：协议 5 已经去掉了那些方法，旧机制留着也没有对端可用。
5. schema v6（§3.7）：`log_received`，删 kv `replicationDirty`/`backfill`。
6. 指标（§4.9）、README「Upgrading to protocol 5」。

阶段 2 的门禁：

- 测试 N5–N8、N10–N12、N15–N20、N23、N27（不按毒事件越过的部分）、N28（链路部分）。
- 改写 `replication-lost-push`、`replication-cursor`、`replication-position`、`direct-links`、`tls-child`、`tls-bootstrap`、`stop-during-replication`、`causal-reorder`、`uplink-superseded`、`e2e`。
- 多 Host 压测：7 个文件 × 4 路并行 × 3 轮，与 main 交错对照，负载 < 40；降不下来就照跑，并在结论里标「负载下不可信」。
- `perf-p99 --pages` 同上。
- 空闲 10 s 零帧零写。
- 门禁全套：typecheck、全量测试、`routing:eval`、`authority-drill`、web check 与 build、`test:release`。

**阶段 3（不在本文）**：L10b（`final-accepted` 只带引用），以及 relay 证明只带本目标的指派（v14 代码评审 #5 的 N² 体积问题）。

## 10. 验收补充

除 §5 的测试外，再加以下场景：

- 超过 1 MiB 的单个事件。
- 大提交拆帧。
- `prior` 很大的 Thread（3 MiB，分三块；第二块之后断开）。
- 明文转 TLS 后，名字与 hostId 混合的 origin；同一 Host 先按名字、后按 hostId 不写两行 `thread_hosts`。
- 被取代的子 `Peer`。
- 链路在线时页请求超时。
- 纪元用尽（注入小 `EPOCH`）；纪元号到 2^17 时 fail-stop。
- 空扫描（`after` 之后没有行）：`upTo = after`，`done = true`。
- `importPage` 导入的行经日志送出时，条目带正确的 `originHost`/`originSeq`。
- 子 Host 断电后重用 `origin_seq`：Root 存 NULL 序号并计数；反方向同样。
- Root 重启、`stopped` 期间收到的事件不推进位置。
- 镜像滞后在纪元跳过以后显示正常值。

## 11. 不做 / 已知行为

- 直连日志化：直连仍是 live-only。
- `order/relay` 只带引用、L10b：留到阶段 3。
- **断电后重用 `origin_seq`**（rev.2 改写，两个方向）：子 Host 断电丢掉 WAL 尾后，可能把已经发给 Root 的序号再分给新事件；Root 断电同理，影响子 Host。接收方遇到 `(thread, origin, origin_seq)` 冲突、`event_id` 不同时，存这一行、序号写 NULL、计数 `replication.origin_seq_reused`（§3.4）。这一行之后不参与 `lag()` 与 `advance`。丢尾一端已经丢掉的那个原事件，不会从对端送回来：子 → Root（TLS）只送本机起源的行，Root → 子 不回送子 Host 起源的行。
- **墓碑过期之后**：保留期开启时墓碑随视界裁剪。本机墓碑裁剪以后才重建的 Thread，本机序号从 1 重新开始；对端若保留期更长、仍持有墓碑，会拒绝其中序号 ≤ 快照的事件（§12 #4）。
- **升级前手工删除、没有墓碑、仍在视界内的 Thread**：协议 5 的第一次引导会把它从对端复活。按保留期裁剪的 Thread 由发送方的视界过滤挡住（§3.5），手工删除的需要再删一次。
- **`pending_full` 让子 → Root 链路停住**：直到暂存表排空。被暂存事件等的证据来自 Root 自己或别的子 Host 的链路，不来自这条停住的链路，所以会排空；告警 `replication.pending_full` 让人看见。
- **孤儿事件经多条链路到达**：不再被 `seen` 挡住，每次多一次 meta 查找和一次拒绝计数（§3.4）。
- Root 离线时不再经直连补拉（§4.10）。

## 12. 未解决的问题

v16 的 §12 前四条已经关闭：`prior` 分块（§4.5）、`pending_full`（§3.4）、墓碑的保留（§3.5）、页数门禁的取舍（§9，门禁不放宽）。剩下：

1. **rev.2 的改动没有经过独立评审。** 特别是三处评审之外的改动：重建 Thread 时本机序号从墓碑快照之上开始（§3.5）、纪元的 `run`（§3.1、§4.4）、暂时性 `RpcError` 重试（§3.4）。按 Round 99 的规则，阶段 1 的实现以一次 0 CRITICAL 的评审为前提。
2. **页数门禁仍是估计值**：`thread_hosts` 写入（跳过本机之后）和 rowid varint 变长的实际页数，只能在实现后用 `perf-p99 --pages` 量出来。超出时的退路：把回填之外的 `origin_host` 行改为只在第一次出现时写（缓存已经能做到）；varint 没有退路，若单独它就超出，需要用户决定是否接受或缩小 `EPOCH`（缩小会减少纪元容量，2^32 时每纪元约 50 天的满负载写入）。
3. **`holds` 预检的主线程成本**：每个不在 `seen` 里的收到事件多一次主键读。预计可以忽略，但 Root 是主线程瓶颈，需要在多 Host 压测里确认。
4. **各 Host 保留期不同时的墓碑**：一端的墓碑已按自己的视界裁掉、之后重建 Thread（序号从 1 开始），另一端保留期更长、墓碑还在，就会拒绝重建后的前几个事件。可选做法：墓碑裁剪时把各 origin 的快照留在一张只含序号下限的小表里（不随视界裁剪）；或者要求同一网络里各 Host 的保留期一致。需要用户定。

## 13. 第三次评审的处置（rev.2）

| # | 级别 | 发现 | 关闭它的章节 | 不变量 / 测试 |
| --- | --- | --- | --- | --- |
| C1 | CRITICAL | 墓碑按 Thread 一律拒绝，挡掉删除后 follow-up 重建 Thread 的合法事件 | §3.5 位置快照 `deleted_threads(thread_id, origin_host, max_seq, deleted_at)`；按 `originSeq ≤ 快照` 或 `at ≤ deleted_at` 拒绝；重建后本机序号从快照之上开始 | N26、N13 |
| C2 | CRITICAL | `log/page` 不带日志身份，换库或恢复的库让接收方把新行当重复丢掉 | §4.4 请求带 `{id?, epoch?, after}`，响应和帧都带 `{id, epoch}`；§3.1 纪元加 `run`；§3.7 `log_received` 存纪元 | N23 |
| I1 | IMPORTANT | 阶段 1 扇出在 `COMMIT` 之前运行，事务内未命中会把未提交状态填进缓存 | §3.3 扇出读「缓存 ∪ 行表」；事务内未命中的填充经行表，回滚丢弃 | N25 |
| I2 | IMPORTANT | 阶段 1 不能删 kv `replicationDirty`/`backfill`，协议 4 还在用 | §3.6 v5 保留；§3.7 v6 删键；§6 | §9 迁移测试 |
| I3 | IMPORTANT | 校验失败被当成可重试，`subthread.closed` 这样的必拒事件每条停链路约 10 s；BUSY/I/O 可能被当毒事件越过 | §3.4 错误分类表与抛出点改造；§4.6 只有「其他异常」类可越过 | N27、N8 |
| I4 | IMPORTANT | Supervisor 与 connector CLI 也打开 Store，会各开纪元 | §3.1 显式 `openLog()`，只由持写租约的守护进程调用；未打开时插入抛出；`n ≥ 2^17` fail-stop | N24（并入 N2 的测试） |
| I5 | IMPORTANT | 断电后两个方向都会重用 `origin_seq` | §3.4 冲突时存 NULL 序号并计数；§11 改写为两个方向 | §10 |
| I6 | IMPORTANT | 已持有事件的重送有副作用（`seen` 重启后为空；`updateMeta` 会把 `lastActivityAt` 往回改） | §3.4 `holds` 预检 → `consumed`，不写、不发布 | N22 |
| I7 | IMPORTANT | `prior` 失败时「推进到上一条 `pos`」无意义；毒事件按位置记不住 `prior` 里的事件 | §4.5 `prior` 失败停在 `after`；§4.6 按 eventId 的跳过集合 | N8 |
| M1 | MINOR | `Peer.receive` 先 `await` 再 `respond`，同步切实时的论证不成立 | §4.4 `handleSync` 同步 `reply`；§4.11 | N10 |
| M2 | MINOR | `commitGroup` 在 `COMMIT` 前清 `grouped`，钩子的帧会绕过闸门；钩子异常未处理 | §3.2 显式 `outboundGate.defer`；钩子异常清行表、作废缓存、对端转 `catchup` | N4、N28 |
| M3 | MINOR | 空扫描的 `upTo` 与 `done` 判定 | §4.4 `upTo = max(after, 最后扫过的)`；`LIMIT 501` | §10 |
| M4 | MINOR | 纪元跳过后镜像滞后显示约 2^36；rowid varint 变长 | §3.1 滞后按纪元计算；两者都计入 +1% 门禁（§9） | §10、§9 |
| M5 | MINOR | `thread_hosts` 写本机是浪费；只查一个键会写重复行 | §3.3 跳过本机；名字与 hostId 两个键都查 | §10 |
| M6 | MINOR | 「第一次解析出父 Order」只在每个进程里成立 | §3.3 回填父 Order 来源，并且每个事件都确保这一行（缓存命中不发语句） | §9 迁移测试 |
| M7 | MINOR | 引导会复活升级前被裁剪的 Thread | §3.5、§4.2 接收方在 `log/page` 带 `horizon`，发送方跳过 `last_activity` 更早的 Thread | N14 |
| M8 | MINOR | `importPage` 的行 JSON 里没有 `originHost`/`originSeq` | §3.2 行表取列；§4.3 条目显式带两列 | §10 |
| M9 | MINOR | §1(a)/§3.4 没有反映 `orphanEvents` | §1(a) 更新现状；§3.4 阶段 1 用「孤儿不进 `seen`」替换，§6 删除 | N9 |
| M10 | MINOR | N1 的测试要在纪元提交之后连 `-wal` 一起复制 | §5 N1 | N1 |
| 开放点 1 | 用户决定 | `prior` 超过 `maxPayload` | §4.5 分块：帧转 `catchup`，页带 `priorCursor`、`upTo = since − 1`；不设 Thread 大小上限 | N11 |
| 开放点 2 | 用户决定 | `pending_full` | §3.4 子 → Root 重试不越过；Root → 子 计数越过；两向告警；不驱逐 | N27 |
| 开放点 3 | 用户决定 | 墓碑无上限 | §3.5 保留期关闭时无上限，开启时按视界裁剪 | N13 |
| 开放点 4 | 用户决定 | +1% 页数门禁 | §9 门禁不放宽，包含 M4 与 M5 | §9 |

**与评审建议不同的地方**（三处，都是在建议之上补一步，理由如下）：

1. **C1：重建后本机序号的下限。** 只按建议做快照，`deleteThreads` 删掉 `events` 以后 `nextOriginSeq` 回到 1，重建后本机写的事件序号 ≤ 快照，会被所有持有墓碑的对端拒绝，恰好重现 C1。所以 `nextOriginSeq` 在 `MAX` 为 0 且有墓碑时从快照之上开始（§3.5）。墓碑判定另加内存 id 集合，让没有墓碑的常见路径零语句。
2. **C2：纪元带 `run`。** 只比纪元号，挡不住「用纪元提交之前的备份恢复」：恢复后重新打开得到的纪元号，与接收方见过的最大值相同，rowid 却重新从同一个基数开始。`run` 是每次 `openLog()` 生成的随机数，同号不同 `run` 也重置（§3.1、§4.4）。另外发送方在身份不相容时回 `mismatch` 而不扫描，省掉一页白扫。
3. **I3：暂时性 `RpcError`。** 「每个 `RpcError` 都是 `rejected`」会把 `daemon_draining`、`thread_busy`、`unavailable` 这类「稍后再试」的错误变成永久丢弃。它们单列为重试、永不越过（§3.4）。表驱动测试保证这条路径上新加的 code 必须被分类。
