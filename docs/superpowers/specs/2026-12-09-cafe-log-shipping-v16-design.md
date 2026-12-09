# cafe 架构演进 v16：L10 完整版合订本 —— Host 间按接收方位置的日志传送（协议 5）

> 上一版：[v15](2026-12-09-cafe-log-shipping-v15-design.md)。v15 的 §2 是正文，§9（第一次评审）和 §9.2（复审）的处置优先于 §2。本文把这些处置全部并进正文，**没有覆盖正文的评审附录**：本文就是设计本身，v15 只作历史记录。#319 总纲的优先级不变：性能 > 技术债少 > 算法好 > 好维护 > 代码量少。
>
> 与 v15 处置的不同之处都标了「**v16 改**」。一共六处，每处都用一个更简单的机制同时关掉了一个 CRITICAL 和它的处置带出来的问题（§7.3）。

## 0. 状态与读法

- **本文只有设计，没有代码。** 实现的前提是第三次独立评审 0 CRITICAL（Round 99 用户拍板）。
- **先做存储层（阶段 1，§9）。** 存储层不改协议，在协议 4 下就能单独上线并单独评审。链路层（阶段 2，协议 5）要等存储层合并以后才开始。
- 阅读顺序：§2 模型 → §3 存储层 → §4 链路层 → §5 不变量 → §7 评审追溯 → §8 备选方案与推荐 → §9 分阶段。

## 1. 现状（main @ Round 99，对码）

Host 间复制靠「推送 + 事后比位置 + 拉补」三层叠起来：

| 机制 | 位置（`packages/daemon/src`） | 做什么 |
| --- | --- | --- |
| 推送 | `daemon.ts` `publishRecordedEvent` → `uplink.notifyBatched` / `fanOutToChildren` | 发布时每提交一帧 `thread/events`。Root 的扇出按**内存** `registry` 选子 Host |
| dirty 集 | `markBackfill`（4 处调用）、`saveBackfill`、kv `replicationDirty`/`backfill` | 子 Host 在 Root 离线时记下写过的 Thread；每次标记都把整个数组重写进 kv |
| 子 Host 重试 | `retryReplication` → `flushBackfill`（每 2 s）：dirty 遍、`pullLagged`、`askAhead` | `askAhead` 发 `thread/replication-state`，带最近 500 个或本周期碰过的 Thread |
| Root 提示 | `replicationHints`、`sendReplicationHints`（每 2 s）→ 子 Host 的 `replicationTouched` | 告诉子 Host「这些 Thread 推给过你」，让它下一个周期去比 |
| Root 拉子 Host | `pullFromChild`（`thread/replication-dirty`）、`pullFromChildren`（`persistentLag`），以及 `replicationState` 处理函数里的反向拉取 | Root 从子 Host 补自己缺的 |
| 拉取本身 | `replication.ts` `Replication`（229 行）：每个 `(Thread, origin)` 一次 `thread/events-since`，按时间 k 路归并 | 补洞 |
| 位置 | `origin_seq_max.applied`（触发器维护）、`lag()`、`advance` | 每个 `(Thread, origin)` 已无洞到达的位置 |

这些机制都在猜「对方收到没有」。对码时看到的代价：

- **主线程开销。** Root 的 `replicationState` 处理函数对请求里的每个 Thread（上限 1000）各发 2 条查询（`originsOf`、`reachedOf`）。在负载下，每个活跃的子 Host 每 2 s 来一次。Round 98 的测绘里，主线程的瓶颈就是 `commitGroup` 加上 SQLite `run`。
- **空闲不为零。** 只要上一个周期有活动，就有提示帧和比对请求。
- **与推送赛跑的拉取和 `advance` 写**：`persistentLag` 只是把它们推迟了一个周期。
- **可证明的缺口**：
  - (a) 明文下，回复先于创建到达时，`writeRecordedEvent` 先 `rememberEvent` 再 `if (!meta) return`。这个事件 id 就留在了 `seen` 里，之后拉取送来的同一事件会被当成重复跳过（v15 C2 的现码证据）。
  - (b) Root 重启后、子 Host 的 Agent 还没注册时，扇出找不到该子 Host（v14 §9 #2）。
  - (c) `askAhead` 只比最近的 500 个 Thread。

## 2. 模型

**每条「子 Host ↔ Root」链路的每个方向，都是一条有序日志的传送：按发送方的落盘顺序，位置由接收方持有。** 两个方向互相独立，Root 和子 Host 用同一套代码。直连（ADR-0004）仍是 live-only、尽力而为，不进日志。

- **发送方日志** = 本机 `events` 表，按 rowid 排序。rowid 由存储层保证单调、跨崩溃不重用（§3.1）。单连接、串行事务，所以 rowid 顺序 = 提交顺序 = 本机的因果顺序。
- **接收方位置** = `(peerKey, logId) → pos`：已经应用（或确定地越过）的最后一个发送方 rowid。
- **发送方从不认为某个位置「已送达」。** 它只在内存里记着本连接上「送到了哪里」（`sentUpTo`），断开即丢。
- **缺口在帧到达时发现**：每帧带 `after`，接收方的位置 ≠ `after` 就丢弃整帧，从自己的位置分页追赶（go-back-N）。
- **相关性**：Root → 子 方向按持久的 `thread_hosts` 过滤（§3.3）。子 → Root 方向按 origin 过滤（§4.2）。帧和分页用**同一个**相关性函数。

## 3. 存储层（阶段 1，不改协议）

### 3.1 单调的日志位置：每次启动开一个新 rowid 纪元（关 C3、R4；**v16 改**）

- kv `logId`：建库时随机生成，从不改变。
- kv `logEpoch`：整数，每次启动加 1。
- 常量 `EPOCH = 2^36`。`node:sqlite` 默认把整数读成 JS number，精确上限是 2^53，所以要留出 2^17 个纪元。每个纪元能装 6.9×10^10 个事件，按 1000 事件/秒算约 795 天。
- **`Store` 打开时**，在任何事件写入、任何链路建立之前：
  1. `PRAGMA synchronous = FULL`。
  2. 在一个事务里：`e = logEpoch + 1`，`base = e × EPOCH`；断言 `MAX(events.rowid) < base`，不成立就拒绝打开（不变量破坏）；写 `logEpoch = e`；`COMMIT`。
  3. `PRAGMA synchronous = NORMAL`。之后 `nextRowid = base`。
- **为什么够**：FULL 提交使它之前的整个 WAL 持久，所以 `logEpoch = e` 落盘了。上一次运行发出过的任何 rowid（包括断电时随 WAL 尾一起丢掉的）都落在 `[(e−1)·EPOCH, e·EPOCH)` 里，本次运行的 rowid 全部 ≥ `e·EPOCH`。所以不需要干净关停标记，也不需要 `eventsRowidFloor`。v15 的 R4 是「标记在 NORMAL 下不持久」，这个问题随标记一起消失。
- **所有** `INSERT INTO events` 走同一个辅助函数，显式写 `rowid = nextRowid++`。包括 `appendEvent` 和 `importPage`，今天两处各写一遍 INSERT（I8）。
  - `nextRowid` 永不回退：回滚留下的 rowid 空洞无害。
  - 每次插入不多发任何语句。
- **纪元用尽**：在最外层 `BEGIN` 之前检查。如果 `nextRowid > base + EPOCH − 2^20`，就先按上面三步开新纪元。实际上不会发生；测试注入一个小的 `EPOCH` 来覆盖这条路径。
- **`events` 不得 VACUUM。** `events` 的主键是 `event_id TEXT`，rowid 是隐式的，VACUUM 可能给它重新编号。今天代码里没有 VACUUM；将来要加，就必须同时换 `logId`（M2）。
- rowid 冲突（`events` 的 rowid 主键约束）是不变量破坏，fail-stop（R11）。
- 顺带删除：`deleteThreads` 里为镜像和搜索水位做的 `clampTo` 钳制。rowid 不再重用，就不需要它了（M6）。

### 3.2 提交行表：帧由提交出来的行构造，而不是由发布路径构造（关 C1、R1、R5、R7）

- `Store` 为当前最外层事务维护一张内存**行表** `journal`，里面有两类项：
  - 事件行 `{ rowid, threadId, originHost, json, via? }`。`via` 是这一行从哪条 Host 链路收进来的（本机起源的行没有）。
  - `thread_hosts` 新增项 `{ threadId, host, since }`（§3.3）。
- **随回滚截断**，与今天的 `committed.length` 用同一组位置：
  - `SAVEPOINT` 记下长度，`ROLLBACK TO` 时截回去。
  - `ROLLBACK`、`COMMIT` 失败、`lostWholeTransaction` 时清空。
  - 实现上，这四处与 `committed` 共用一个辅助函数，不允许各写一份（R7）。
- **提交钩子** `onCommitted(journal)`：在 `commitGroup` 和最外层 `transaction()`（`durably()` 也走它）的 `COMMIT` 成功之后、`onGroupCommitted` 与 after-commit 动作之前调用（R5）。钩子按顺序做三件事：
  1. 把行表里的 `thread_hosts` 新增项并入相关性缓存（R1：缓存先更新，再组帧）。
  2. 交给链路层组帧（§4.3）。
  3. 清空行表。
- 链路层把日志帧**追加到出站闸门 `outbox` 的队尾**，排在本组其他所有帧之后，随后 `onGroupCommitted` 放行（R6）。独立事务不经过闸门（闸门只在组里扣帧），所以 `COMMIT` 之后直接发送。
- 发布路径（`publishRecordedEvent`）**不再向 Host 链路发落盘事件**，只发 live-only 事件（心跳），方法仍是 `thread/events`，不带位置。订阅者、UI、SSE 不变。直连的实时推送照旧走发布路径。

### 3.3 持久的相关性 `thread_hosts`（关 v14 §9 #2；I5、I6、I7、R1）

```sql
CREATE TABLE thread_hosts (thread_id TEXT NOT NULL, host TEXT NOT NULL, since INTEGER NOT NULL,
  PRIMARY KEY (thread_id, host)) WITHOUT ROWID;
CREATE INDEX thread_hosts_host_since ON thread_hosts(host, since);
```

- **只由 Root 写**，在让该 Host 变得相关的那个事件的**同一个事务**里，`INSERT OR IGNORE`。`since` = 那个事件在 Root 上的 rowid。
- **写入时机**：
  - `order.created` / `order.replaced`：写创建者 Host。
  - 任何带指派的事件（`eventAssignments`）：写每个指派的 `targetHostId`。
  - 任何事件在 Root 上**第一次**解析出 `linkedParent` 时：写父 Order 所在的 Host（I6）。
  - 任何事件：写它的 `origin_host`。
- **键的规范化**：写入和回填都经 `host_identities` 规范成 hostId；查不到绑定时存名字。相关性判断同时匹配对端的名字和 hostId（I5）。
- **缓存**：内存 LRU，上限 4096 个 Thread。缓存未命中时读一次 `thread_hosts`。
  - 写入先查「缓存 ∪ 本事务行表里的新增项」，命中就不发语句。
  - 新增项只在提交钩子第一步并入缓存，回滚随行表丢弃（I7、R1）。
- **阶段 1 就用上它**：Root 实时扇出（`fanOutToChildren`）改读这个缓存，不再读内存 `registry`。这一步在协议 4 下就修掉了 v14 §9 #2：Root 重启后、Agent 注册之前也能送达。
- **回填**：放在 schema v4 这一级里（§3.6），不做成启动时按 kv 判断的一次性修复。这正是 Round 98/99 留下的「一次性修复收进迁移阶梯」。
  - 来源有两个：`origin_seq_max` 的 `(thread_id, origin_host)`；以及 `event_assignments` 关联到的事件，解析 JSON 取 `targetHostId`。
  - 回填的行 `since = 0`。子 Host 上也跑这一步，产生的行无害，但不会被读。
- **删除**：`deleteThreads` 在同一个事务里删掉 `thread_hosts` 行，并清掉对应的缓存（M6）。

### 3.4 应用结果分类与 `seen`（关 C2；I1、I2）

`recordEvent`（经 `writeRecordedEvent`）对 Host 链路的调用返回明确结果，不再静默 `return`：

| 结果 | 含义 | 推进位置 | 进 `seen` |
| --- | --- | --- | --- |
| `stored` | 写进 `events` | 是 | 是（提交后，Round 93 规则不变） |
| `staged` | 写进 `pending_events`（TLS 证据未到；ADR-0009） | 是 | 否 |
| `consumed` | 确定性的合法跳过：已持有、关闭后不允许、`prepareEventDisposition` 判为 skip | 是 | 已持有的才进 |
| `rejected(reason)` | 确定性的拒绝，计入健康指标 `replication.skipped{reason}` | 是 | **否** |
| 抛出 | 可重试：`stopped`、`SQLITE_BUSY` 等其他异常 | 否 | 否（Round 93 回滚时已删） |

- `reason` 是白名单，用类型化错误，在抛出点改造：
  - `event_conflict`、`assignment_conflict`、`pending_full`、`bad_source`；
  - `tombstoned`（§3.5）；
  - `orphan`：非创建事件，Thread 未知，而且不能暂存，即明文链路；
  - `orphan_expired`：Thread 未知，且事件早于本机保留期视界（§3.5）；
  - 唯一索引冲突。rowid 冲突不在其中，它走 fail-stop（R11）。
- **修现存缺陷**：今天对非创建事件是先 `rememberEvent`，再 `if (!meta) return`。改为在 `!meta` 时先从 `seen` 删掉这个 id，再返回 `rejected(orphan)`。不变量：`seen` 里只有 `stored` 或已持有的事件（§5 N9）。
  - 直连收到的孤儿事件同样不进 `seen`，它之后会经日志送达。
- 证据未到的 `bad_identity` 改为暂存，不再算拒绝（I1）。
- `stagePendingEvent` 是组内 savepoint，暂存与事件同提交（M7）。

### 3.5 墓碑与保留期视界（关 R3）

- `deleted_threads(thread_id PRIMARY KEY, deleted_at) WITHOUT ROWID`，由 `deleteThreads` 在同一个事务里写入。墓碑 Thread 的任何事件（包括创建）一律 `rejected(tombstoned)`，防止全量追赶把已删除的历史复活。
- **保留期视界**：`horizon = now − retention.days`；保留期关闭时没有视界。
  - Thread 未知、事件 `at < horizon` 的**非创建**事件：`rejected(orphan_expired)`，**不暂存**。这条规则覆盖升级前被裁剪、没有墓碑的 Thread，所以 `pending_events` 不会被引导时的全量扫描挤满（R3 的本体）。
  - 创建事件不受视界限制。一个创建很早、但仍然活跃的 Thread 新加入时必须能建起来。
- 墓碑随保留期一起裁剪：`deleted_at < horizon` 的删掉。墓碑过期以后，旧创建事件仍可能把 Thread 复活，但它的最后活动早于视界，下一次保留期扫描就会再删掉它。这是升级时的一次性行为，写进 §11。

### 3.6 schema v4（迁移阶梯）

在同一个 `BEGIN IMMEDIATE` 里、拿到锁后重读：

- 建表：`log_received(peer TEXT, log_id TEXT, pos INTEGER, PRIMARY KEY(peer, log_id)) WITHOUT ROWID`。
- 建表：`thread_hosts` 及其索引，并完成回填。
- 建表：`deleted_threads`。
- kv：`logId` 没有就生成；`logEpoch` 没有就置 0。
- 删 kv `replicationDirty`、`backfill`。阶段 1 先保留读取它们的代码；阶段 2 删代码时，由 v4 这一级保证键已经不在。
- `PRAGMA user_version = 4`。

v15 的 `origin_seq_max.known` 列和对应的部分索引改动（I4、R8）**不再需要**（§4.5）。

## 4. 链路层（阶段 2，协议 5）

### 4.1 角色与对端键

- `peerKey`：TLS 链路是对端的 `hostId`，明文链路是对端的 host 名，与 `events.origin_host` 的取值规则相同。
- 每条连接（`Peer` 对象）上，两个方向各有一个状态：
  - 本机作为**发送方**：`catchup | live(sentUpTo)`。
  - 本机作为**接收方**：`idle | paging | live`，另加持久位置 `pos`。
- 状态挂在 `Peer` 对象上。每条新连接两个方向都从 `catchup` / `idle` 开始（I10）。
- 接收方忽略**非当前** `Peer` 的帧和页响应，例如被取代的上行。持久位置按 `(peerKey, logId)` 存。

### 4.2 相关性（一个函数，帧和分页共用；关 R2）

`relevant(peer, row)`：

- **Root → 子**：`thread_hosts` 里有 `(row.threadId, peer)`，且 `since ≤ row.rowid`，且 `row.originHost ∉ keys(peer)`（不回送，§9 #7）。
  - 「`since ≤ rowid`」是「按行当时的相关性」：加入点之前的行不进条目，由 §4.5 的 `prior` 恰好送一次。
- **子 → Root，TLS**：`row.originHost ∈ keys(self)`，只送本机起源的行。与今天一致。
- **子 → Root，明文**（R2，**v16 细化**）：`row.originHost ∉ keys(root)`。
  - 也就是说，子 Host 也送它从直连收到的别人起源的行。子 Host 的日志顺序就是它的因果顺序，所以它持有的创建事件一定先于它对这个创建的回复到达 Root。Root 没有暂存也不会收到孤儿。
  - Root 起源的行不回送。
  - 实时帧另外跳过本次提交里 `via = 上行` 的行；分页靠 origin 规则已经排除了大部分这类行，剩下的（别的子 Host 起源、经 Root 转来的行）Root 按主键读一次就跳过。
  - 这只在明文下多占一些带宽，TLS 不变。

### 4.3 帧

```
log/append { id, after, upTo, entries: [{ pos, env }], prior?: [{ threadId, entries: [{ pos, env }] }] }
thread/events { events: env[] }   // 只有 live-only 事件，不带位置
```

- 提交钩子对每个处于 `live` 的对端，从行表里按 `relevant` 选出条目，发 `after = sentUpTo`、`upTo = 本次提交行表里最后一个 rowid` 的帧，然后 `sentUpTo = upTo`。
  - `upTo` 覆盖整次提交，包括被过滤掉的行。
  - 一次提交对某个对端选出 0 条、也没有 `prior` 时，**不发帧**，`sentUpTo` 也不动。接收方的位置停在旧值，下一帧的 `after` 仍然等于它。
- **字节上限**：条目超过 1 MiB 就拆成多帧，`after`/`upTo` 首尾相接（R9）。每帧至少一个条目（M1）。
- live-only 事件单独成帧，用 `thread/events`，不带位置。接收方总是应用它们，不影响位置（M5、§9 #9）。

### 4.4 分页追赶（接收方驱动）

```
log/page { after }  →  { id, entries: [{ pos, env }], prior?, upTo, done }
```

**发送方**：

- 处理函数开头断言 `!store.inTransaction`，不成立就 `setImmediate` 推迟。这样它只读已提交的行，整个处理过程只读、不开组。
- 收到请求即把该对端的发送状态设为 `catchup`：之后的提交不再给它发日志帧。
- 扫描分两步（R10）：
  1. `SELECT rowid, thread_id, origin_host FROM events WHERE rowid > ? ORDER BY rowid LIMIT 500`。
  2. 对相关的行再按 rowid 读 `json`。
- `upTo` = 扫过的最后一个 rowid（被过滤的行也算扫过）。字节超过 1 MiB 就截断，`upTo` 取最后一个放进页里的条目的 rowid，每页至少一个条目。
- `prior`：`thread_hosts` 里 `host ∈ keys(peer)` 且 `since ∈ (after, upTo]` 的 Thread（走 `thread_hosts_host_since` 索引）。
- `done` = 扫到了日志末尾。
- **切到实时**：回答 `done: true` 时，在**同一个同步步骤**里把发送状态设为 `live(sentUpTo = upTo)`，再 `send()` 响应。
  - 此时没有打开的组，所以 `outbox` 是空的。
  - `send()` 先冲掉的批里只可能有 live-only 帧，因为状态是 `catchup` 时不产生日志帧。
  - 之后的日志帧产生于之后的提交，在线路上一定排在响应之后。

**接收方**（**v16 改**：去掉帧缓存，关 I3、R12）：

- **页响应在消息处理函数里同步应用**，不经 promise 续延。`Peer.request` 增加同步响应回调。这样页响应与之后的日志帧按线路顺序处理。
  - v15 I3 的根因是：promise 在微任务里解析，而 `ws` 可能在同一个宏任务里连续派发多条消息。
- **`paging` 状态下丢弃所有 `log/append`**，不缓存。丢掉的帧都是发送方处理页请求之前发出的，它们的行 ≤ 页扫描开始时的已提交末尾，必定被这次或后续的页覆盖。
- 整页在一个同步步骤里应用，然后把内存位置推进到 `upTo`。
- `done` 为 false 就立即请求下一页；为 true 就进入 `live`。
- 请求失败（超时、断开）：位置不动。链路在线时由 2 s 定时器重试，每个对端至多一个在途请求（I9）。

**时机**：TLS 在 `host/ready` 之后，明文在 hello 完成之后，两端各自作为接收方发起第一次 `log/page`。

### 4.5 加入点之前的历史随帧送达（关 I4；**v16 改**，替代 `joined` 摘要与 `known` 列）

- 一个 Thread 在 `(after, upTo]` 里对某对端变得相关（`thread_hosts.since` 落在这个区间），这一帧或这一页就带上 `prior`：该 Thread 中 `rowid < since`、且 origin 不是该对端的全部行，按 `seq` 顺序。
  - 帧的情形用行表里的新增项判断；页的情形用 `thread_hosts_host_since` 索引。
- 接收方**先应用 `prior`，再应用 `entries`**。
- **补洞义务是持久的，却不需要新状态**：`prior` 应用完成之前，位置不会越过 `since`。中途可重试失败、断开或崩溃，都会从旧位置重新分页；`since` 仍在区间里，`prior` 就会再送一次。
- 所以不需要 `origin_seq_max.known`、`joined` 摘要，也不需要 `pullThread`。
- **大小**：`prior` 不计入 1 MiB 的软上限，一个 Thread 的历史整块随帧走。`ws` 默认 `maxPayload` 是 100 MiB，代码里没有改过。超过这个大小的单个 Thread 是已知限制（§12）。

### 4.6 应用与位置推进

- **go-back-N**：`live` 状态下，`log.id` 与 `after` 都等于自己的位置才应用。
  - `upTo ≤ pos`：重复帧，忽略。
  - 其他情况（有缺口，或 `id` 不同）：丢弃整帧，进入 `paging`，从 `pos` 开始。
- **逐条应用**，结果按 §3.4 分类。
  - 可重试失败：停在这一条之前，位置推进到上一条的 `pos`（帧和页的条目都带 `pos`，所以能精确定位）；2 s 后从这里分页。
  - 同一个 `pos` 连续 5 次可重试失败，就按 `rejected(poison)` 越过（M4：毒事件让链路停约 10 s，接受）。
- 全部条目处理完，位置推进到 `upTo`。被过滤或越过的位置也算推进（§9 #17）。推进与应用在同一个同步步骤里完成。
- 越过（`rejected`、`consumed`）且带 `originSeq` 的事件调用 `replication.advance`，让 `lag()` 只在真缺口时非零。这种情况少，写入可以忽略。

### 4.7 位置的持久化：搭下一个事务（**v16 改**，替代 2 s 独立写）

- 内存位置有变化、且距上次写入 ≥ 2 s 时，在**下一个最外层 `BEGIN` 之后**写一行 `log_received`，做法与 Round 93 的导出水位 `flushMirrorCursor` 一样。`stop()` 时再写一次。
- **为什么安全**：最外层 `BEGIN` 时没有打开的事务。此刻内存位置覆盖的事件，要么已经提交，要么不写盘（`rejected`、`consumed`）。组提交失败是 fail-stop。所以磁盘上的位置只可能落后于已提交的事件，不会超前（v15 §9 #4）。
- 崩溃后从较旧的位置重拉。已持有的事件按主键跳过，不写任何东西；暂存的事件 `stage` 幂等。
- **代价**：每个对端每 2 s 至多一行，不多一次提交；空闲时零写。

### 4.8 引导 = 位置 0（关 C4；**v16 改**：没有特殊路径）

- 没有 `(peerKey, logId)` 的位置，就当作 0。这覆盖协议 5 升级、换库（`logId` 变了）、新 Host 和明文转 TLS（`peerKey` 变了）。
- 从 0 开始按相关性全量分页。接收方按主键跳过已持有的行，只读不写。墓碑与视界（§3.5）防止复活和暂存表被挤满。
- 每个 `(peerKey, logId)` 只发生一次。

### 4.9 残余空洞与指标

- 日志自己能闭合缺口，所以**不再有拉补路径**。剩下的空洞只来自 `rejected`，而它们按定义拉了也补不上。
- `lag()` 降为健康指标 `replication.lag`，`replication.skipped{reason}` 是计数器。两者在 `/api/health` 可见。
- 空闲时复制没有定时器工作。只有一个 2 s 定时器：链路在线、处于 `paging`、且没有在途请求时，才重发页请求。

### 4.10 直连与离线

- 直连仍是 live-only 的尽力推送，不进日志，也不做追赶。
- **行为变化**：Root 离线期间，子 Host 不再从直连拉补（今天 `replicationPeer()` 会退到 `linkTable.firstOpen()`）。直连上丢掉的推送，等 Root 回来后由日志送达。
- `deliverReportToRoot`：Root 离线时照常抛 `report_pending`，但不再打 dirty 标记。重连后日志送达。

### 4.11 协议 5

- `PROTOCOL_VERSION = 5`；README 加「Upgrading to protocol 5」。所有 TUI 会话要再重启一次。
- 新增 `log/page`、`log/append`。
- 删除 `thread/replication-state`、`thread/replication-hint`、`thread/replication-dirty`、`thread/events-since`。
- `thread/events` 只用于 live-only 事件。
- 客户端（Customer、UI、SSE）帧不变，只改版本号。

## 5. 不变量（每条都有对应的测试）

| # | 不变量 | 测试 |
| --- | --- | --- |
| N1 | 本次运行插入的每个 `events` 行的 rowid，大于此前任何一次运行可能发出过的 rowid，包括随 WAL 尾丢掉的 | `log-epoch.test.ts`：模拟丢尾（插入若干行后，用本次运行开始时的库文件副本重开）→ 新 rowid 大于丢掉的那些；连续两次「断电」 |
| N2 | 所有写 `events` 的路径都经同一个插入辅助函数，显式写 rowid，并进行表 | 同上：`appendEvent`、`importPage` 各插一行，rowid ≥ 基数；源码里 `INSERT INTO events` 只出现一次 |
| N3 | 提交钩子收到的行表恰好等于本次提交的行：savepoint 回滚、提交失败、整事务丢失之后，不含任何未提交的行 | `commit-journal.test.ts` |
| N4 | 日志帧只在 `COMMIT` 之后离开进程，并排在同组其他帧之后 | `commit-journal.test.ts`（闸门顺序） |
| N5 | 对同一对端、同一 rowid 区间，帧选出的条目与 `log/page` 选出的条目相同 | `log-relevance.test.ts` |
| N6 | 对 `live` 对端，每个已提交的相关行恰好出现在一帧里；连续帧满足 `after(k+1) = upTo(k)` | `log-link.test.ts`：发布顺序与 rowid 顺序不同（`order.replaced` 与它触发的取消）；追加后未发布的替换；本地 `rootOnline` 仍为 false 时对端已 `live` |
| N7 | 磁盘上的接收方位置永远 ≤ 已提交（或确定越过）的事件 | `log-crash.test.ts`：位置落后于已提交事件时重启，重拉，不重复写 |
| N8 | 位置只在 `stored`/`staged`/`consumed`/`rejected` 之后推进；可重试失败不推进，连续 5 次后按 `poison` 越过 | `replication-lost-push.test.ts`（改写） |
| N9 | `seen` 只含 `stored` 或已持有的事件；孤儿、拒绝、暂存的事件都不在其中 | `causal-reorder.test.ts` 加明文版：跨两个子 Host，回复先于创建 |
| N10 | `paging` 时丢弃所有 `log/append`；页响应按线路顺序同步应用；`done` 页与之后的实时帧在同一次冲刷里也不丢不重 | `log-link.test.ts` |
| N11 | 在 `(after, upTo]` 里加入的 Thread，位置越过 `since` 之前，它的完整历史已经应用 | `log-join.test.ts`：已有 Thread 新指派到某子 Host；中途断开 |
| N12 | 不回送：Root 从不把子 Host 起源的行发回给它；明文子 Host 不发 Root 起源的行 | `log-relevance.test.ts` |
| N13 | 墓碑 Thread 的任何事件都是 `rejected(tombstoned)`；`deleteThreads` 同一事务写墓碑、删 `thread_hosts` 并清缓存 | `log-tombstone.test.ts` |
| N14 | 未知 Thread 中早于视界的非创建事件是 `rejected(orphan_expired)`；引导不增长 `pending_events` | `log-bootstrap.test.ts`：协议 5 升级时有子 Host 停机期间的写入，且子 Host 没有 Root 起源的事件 |
| N15 | 空闲 10 s：零帧（心跳除外）、零写 | `replication-idle.test.ts`（改写） |
| N16 | 每条新连接从 `catchup`/`idle` 开始；非当前 `Peer` 的帧与页被忽略 | `uplink-superseded.test.ts`（改写） |
| N17 | 每个对端至多一个在途页请求；链路在线时，超时的页请求由定时器重试 | `log-link.test.ts` |
| N18 | `log_received` 每个对端每 2 s 至多一次写入，只搭现有事务，`stop()` 除外 | `log-crash.test.ts` 计语句 |
| N19 | `logId` 变化（换库）触发从 0 引导，不丢不重 | `log-bootstrap.test.ts` |
| N20 | 稳态下 `lag()` 为空；`replication.skipped` 按原因计数 | `log-link.test.ts` |
| N21 | 相关性来自持久数据：Root 重启后、Agent 注册前，子 Host 仍收到指派给它的事件 | `log-relevance.test.ts`（阶段 1 下以扇出验证） |

## 6. 删除清单（阶段 2 删掉的补丁机制）

| 删除 | 由什么代替 |
| --- | --- |
| dirty 集：`backfill`、`markBackfill`（4 处）、`saveBackfill`；kv `replicationDirty`/`backfill` 及启动时读取它们的代码 | 子 → Root 日志从 Root 的位置续传 |
| `retryReplication`、`flushBackfill`（dirty 遍、`pullLagged` 遍、`askAhead` 遍）、`pullReplication` | 接收方驱动的分页 |
| `replication.ts` 整个文件：`Replication`、`pullThreads`、`pullThread`、按时间 k 路归并、`askAhead`、`pullLagged`、`persistentLag`、`PullSource` | 日志按发送方顺序送达，`prior` 补加入点之前的历史 |
| `store/replication.ts` 中的 `eventsSince`、`recentThreads`、`originsOf(Many)`、`appliedOf`、`reachedOf` | 保留 `position`、`advance`、`holds`、`lag`（作指标） |
| `thread/replication-state` 处理函数（含反向拉取）、`Methods.replicationState` | 位置由接收方持有 |
| `thread/replication-hint`、`replicationHints`、`sendReplicationHints`、`replicationTouched` | 帧带 `after`，缺口由 go-back-N 发现 |
| `pullFromChild`、`pullFromChildren`、子 Host 的 `thread/replication-dirty`、`childPullSource`、`childForOrigin` | Root 作为接收方从子 Host 分页追赶 |
| `thread/events-since`、`eventsSincePage`、`replicationPeer` | 同上 |
| `onHostEvents` 的「单个失败只记日志」 | §3.4 的分类 + §4.6 |
| `fanOutToChildren` 的 `registry` 查找（阶段 1 已改为读缓存），以及发布路径向 Host 链路发落盘事件 | 提交钩子组帧 |
| `deliverReportToRoot` 与直连 relay 投递里的 `markBackfill` | 日志 |
| `deleteThreads` 里的 `clampTo` 钳制（阶段 1） | 单调 rowid |

保留：`pending_events` 因果暂存（ADR-0009）、`order/relay`（证明仍带创建事件）、`origin_seq_max` 及其触发器、直连实时推送。

**代码量估计**（以实现后的 diff 为准）：
- 删除：`replication.ts` 229 行，`daemon.ts` 约 270 行，`store/replication.ts` 约 60 行，合计约 560 行。
- 新增：存储层约 200 行，链路层约 250 行，合计约 450 行。
- 净减约 100 行，更重要的是从三层补丁变成一套机制。

## 7. 评审追溯

### 7.1 CRITICAL → 关闭它的章节

| # | 问题 | 由哪里关闭 |
| --- | --- | --- |
| C1 | 帧来自发布调用而不是日志，`(after, upTo]` 里有从未发出的行 | §3.2（提交行表 + 提交钩子组帧，发布路径不再发落盘事件）；N3、N6 |
| C2 | 明文 Root 静默丢弃先于创建到达的回复，却推进了位置 | §4.2 明文子 → Root 送全部非 Root 起源的行（因果顺序）；§3.4 孤儿是 `rejected(orphan)`、不进 `seen`；§4.5 Root → 子 的 `prior`；N9 |
| C3 | 发送方断电后 `MAX(rowid)+1` 重用已发出的 rowid | §3.1 每次启动用 FULL 提交开新纪元；N1 |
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

### 7.3 v16 相对 v15 处置的改动（第三次评审请重点看）

1. **C3/R4**：干净标记 + `floor += 2^32` → 每次启动无条件开新纪元（§3.1）。少一个标记、少一个 `stop()` 写、少一个 kv，并且不再依赖「上次是否干净」的判断。
2. **I3/R12**：接收方帧缓存（上限 256）→ 同步页响应 + `paging` 时丢弃（§4.4）。正确性依据是发送方在收到页请求时就切到 `catchup`。
3. **I4/R8**：`joined` 摘要 + `known` 列 + 部分索引改谓词 + `pullThread` → 帧和页带 `prior`，补洞义务由位置本身承载（§4.5）。`origin_seq_max` 不动；整个拉补路径可以删掉。
4. **C4**：`after: null` + 特殊引导 → 位置缺省为 0（§4.8）。
5. **位置落盘**：2 s 独立写 → 搭下一个事务的 `BEGIN`（§4.7）。少一次提交，安全性论证相同。
6. **R2 细化 / R3 补全**：明文子 Host 按「非 Root 起源」过滤，而不是「全部行」（§4.2）；为没有墓碑的升级前裁剪加了视界规则（§3.5）。

另外新发现并纳入一个现存缺陷：`seen` 在 `!meta` 丢弃之前就已写入（§3.4，N9）。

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
| 不丢事件 | 可证明：位置只落后不超前（N7），缺口在帧到达时发现（N6），加入点前的历史由位置承载（N11） | 可证明（摘要完整），但修复延迟 ≥ 两个交换周期；要求两端对「相关集合」的定义完全一致，否则某个桶永远不收敛 | 不可证明：只对比较过的 Thread 成立；补丁层每轮都在加新情况 |
| 因果顺序 | 发送方 rowid 顺序就是因果顺序；明文 Root 也不会收到孤儿 | 只在单个 Thread 内按时间归并；明文下依赖时钟，有孤儿就丢 | 同 B（今天的行为） |
| 崩溃安全 | 需要纪元（§3.1）；接收方位置搭事务 | 最强：位置由数据推出，不需要纪元 | 同 B |
| 引导 | 位置 0 全量分页，一次 | 天然：摘要不一致就下钻 | 有界集合之外的 Thread 靠运气 |
| 协议 / schema | 协议 5；schema v4 三张表 | 协议 5（删 3 个方法，加摘要）；schema v4 加 `thread_hosts`、墓碑 | 协议 4 不变（不用再重启 TUI）；schema v4 加 `thread_hosts` |
| 代码 | 删约 560，加约 450；一套机制 | 删约 250（dirty、提示、比对），加约 300（摘要、桶下钻）；保留 `Replication` 229 行 | 加约 100，删约 0；三层补丁全部保留 |
| 每次提交的页数 | 发送方 +0 条语句；Root 每个 `(Thread, Host)` 只写一次 `thread_hosts`（约每单 1–3 行）；接收方每对端每 2 s 至多 1 行；赛跑拉取的 `advance` 写消失 | 与今天相同，减去赛跑拉取 | 与今天相同（赛跑拉取仍在） |
| 实时帧 | 每次提交每对端一帧（与今天相同），帧头多约 60 B | 同今天 | 同今天 |
| 空闲 | 零帧、零写、零查询 | 零（摘要不变就不发），但流量下摘要持续变化，每周期都有交换 | 有活动的周期：每个子 Host 每 2 s 一次提示帧 + 一次比对请求；Root 每个 Thread 2 条查询 |
| 追赶（长时间断开） | 按 rowid 顺序扫，每页 500 行一个往返 | 桶下钻，然后每个 `(Thread, origin)` 一个往返，`pullThreads` 逐个 Thread 串行 | 同 B，另加 dirty 遍 |
| 主线程（Root 的瓶颈） | 提交钩子在内存行表上过滤；页扫描只在追赶时发生 | 每事件每对端一次哈希更新 | 每 2 s 每子 Host 最多约 2000 条查询 |

### 8.3 推荐：A（v16 日志传送）

按 #319 的优先级逐条说：

1. **性能**：只有 A 同时做到发送方每次提交零额外语句、空闲零流量、追赶是顺序扫描。C 在 Root 最忙的主线程上留着每 2 s 的逐 Thread 查询。B 的追赶是逐 Thread 往返，长时间断开后最慢。
2. **技术债**：A 删掉整个补丁层和 `Replication` 类，两个方向一套代码。B 删一半、换上另一套状态（摘要和桶下钻，外加一个「跨两轮」的去抖）。C 一点不删。
3. **算法**：A 的正确性来自两点：日志按发送方顺序，位置由接收方持有。不变量可以逐条写出并测试（§5）。B 的跨 origin 因果顺序依赖时钟。
4. **可维护性 / 代码量**：A 估计净减约 100 行；B 约净增 50 行；C 净增约 100 行。

**A 的风险**集中在两处：存储层的纪元与行表，以及链路层的状态机。两次评审的 8 个 CRITICAL 都出在这两处。v16 对此的回应是把机制收窄（§7.3 的六处改动都是删状态，不是加状态），并**先交付存储层**。

**退路**：阶段 1 的内容（`thread_hosts` 扇出、§3.4 分类与 `seen` 修复、墓碑、纪元、行表）恰好也是 C 需要的修复。如果第三次评审在链路层仍出现收敛不了的 CRITICAL，就停在阶段 1，按 C 补上重连时的全量 `askAhead`，协议不变。阶段 1 因此是无悔的一步。

**B 在什么条件下会更好**：如果多 Host 拓扑变成多个对等写者（不再只有 Root 中转），按链路的日志就不再自然。那时应改用 B。今天的拓扑是星形加 live-only 直连，A 更合适。

## 9. 分阶段交付（存储层先行）

**阶段 1：存储层**（协议 4，schema v4）。单独 spec 评审、单独合并、单独上线：

1. 纪元 rowid（§3.1）和统一的事件插入辅助函数；删 `clampTo`。
2. 提交行表 + `onCommitted` 钩子（§3.2）。阶段 1 只用它更新相关性缓存，不组帧。
3. `thread_hosts` + 迁移阶梯回填 + 缓存；`fanOutToChildren` 改读它（§3.3）。
4. `recordEvent` 的类型化结果 + `seen` 修复；`onHostEvents` 按结果记日志和计数（§3.4）。
5. 墓碑 + 视界规则（§3.5）。在协议 4 下，它们同样阻止拉取复活已删除的 Thread。

阶段 1 的门禁：

- 测试 N1–N4、N9、N13、N14（墓碑与视界部分）、N21。
- `perf-p99 --pages` 480 单，与 main 交错：平均每提交页数不高于基线（Round 99：19.13）的 +1%。
- 全量测试。

**阶段 2：链路层**（协议 5）。前提是阶段 1 已合并、第三次独立评审 0 CRITICAL：

1. `log/page`、`log/append`、发送方与接收方状态机、同步页响应（§4.1–§4.4）。
2. `prior`（§4.5）、位置推进与持久化（§4.6、§4.7）、引导（§4.8）。
3. 发布路径停止向 Host 链路发落盘事件。
4. 按 §6 删除，**与 1–3 同一个版本发布、分开提交**：协议 5 已经去掉了那些方法，旧机制留着也没有对端可用。
5. 指标（§4.9）、README「Upgrading to protocol 5」。

阶段 2 的门禁：

- 测试 N5–N8、N10–N12、N15–N20。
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
- `prior` 很大的 Thread。
- 明文转 TLS 后，名字与 hostId 混合的 origin。
- 被取代的子 `Peer`。
- 链路在线时页请求超时。
- 纪元用尽（注入小 `EPOCH`）。
- schema v3 → v4 迁移：在 v3 库上回填 `thread_hosts`，并删掉 kv `replicationDirty`。

## 11. 不做 / 已知行为

- 直连日志化：直连仍是 live-only。
- `order/relay` 只带引用、L10b：留到阶段 3。
- 子 Host 断电后重用 `origin_seq`（既有问题，与本设计无关）：Root 收到时是 `rejected(唯一索引冲突)`，计数，不再静默。
- 升级到协议 5 的第一次引导：被一端裁剪、另一端仍持有的旧 Thread 可能短暂复活，下一次保留期扫描再删掉（§3.5）。
- Root 离线时不再经直连补拉（§4.10）。

## 12. 未解决的问题

1. **单个 Thread 的 `prior` 超过 `ws` 的 `maxPayload`（默认 100 MiB）**：这一帧会失败，链路在这个位置停住，直到第 5 次后按 `poison` 越过，而那个 Thread 的接收方副本不完整。可选做法：`prior` 自己分页（多一种请求）；或者给 Thread 设大小上限。本文没有选，需要第三次评审和用户定。
2. **`pending_full` 被当作永久拒绝，等于确定地丢掉一个合法事件**（v15 已如此）。另一种选法是当作可重试，让链路停住、等暂存表排空；但暂存表不一定会排空。本文按「计数并越过」处理，`pending_events` 满本身由健康指标告警。
3. **墓碑的保留期**：随保留期视界裁剪（§3.5）。如果保留期关闭，墓碑就永久保留，每行几十字节，没有上限。
4. **阶段 1 的页数门禁（+1%）是估计值**：`thread_hosts` 每单 1–3 行写入的实际页数，只能在实现后用 `perf-p99 --pages` 量出来。超出门禁时，退路是把回填之外的 `origin_host` 行改为只在第一次出现时写（今天的缓存已经能做到）。
5. **第三次独立评审尚未进行。** 本文的六处改动（§7.3）都没有经过评审。
