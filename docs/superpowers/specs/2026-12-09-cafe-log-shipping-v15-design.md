# cafe 架构演进 v15：L10 完整版 —— Host 间按接收方位置的日志传送（协议 5）

> 上一版：[v14](2026-12-09-cafe-architecture-master-plan-v14-design.md)。本文实现 v14 §3.C″，逐条回应 v14 §9 #1–#11、#17、#18（帧大小）。#319 总纲的优先级不变：性能 > 技术债少 > 算法好 > 好维护 > 代码量少。

## 0. 用户拍板（2026-12-09，Round 99）

- 本轮做 L10 完整版，允许升到协议 5（所有 TUI 会话再重启一次）。流程是 spec → 独立评审 → 实现。如果评审再出 CRITICAL 而收敛不了，就停在 spec。
- 多 Host 压测等负载低于 40 再跑，降不下来就照跑，并在结论里标「负载下不可信」。

## 1. 现状（main @ Round 98）

Host 间复制靠「推送 + 事后比位置 + 拉补」：

- **推送**：每次提交一帧 `thread/events`（协议 4）。
- **补救**：
  - 子 Host 的 dirty 集，存在 kv `replicationDirty`。
  - 子 Host 每 2 s 跑 `flushBackfill`，分三遍：dirty、`pullLagged`、`askAhead`；`askAhead` 用 `thread/replication-state` 与 Root 比位置。
  - Root 每 2 s 给子 Host 发 `thread/replication-hint`。
  - 子 Host 用 `replicationTouched` 记下本周期碰过的 Thread。
  - Root 有 `pullFromChild`，子 Host 回答 `thread/replication-dirty`；另有 `pullFromChildren`（`persistentLag`）。
  - Root 离线时，`markBackfill` 散落在 4 处。

这些都在猜「对方收到没有」。代价有四：

- 每 2 s 的比对请求与提示帧。
- 与推送赛跑产生的拉取。
- Root 与子 Host 两边各一套「谁落后」的逻辑。
- 约 400 行补丁式代码，多 Host 压测的偶发也都在这一层：`direct-links` 追赶、`replication-lost-push`。

## 2. 模型

**每条「子 Host ↔ Root」链路的每个方向，是一条按发送方日志顺序、由接收方持有位置的有序日志传送。** 直连（ADR-0004）仍是 live-only、尽力而为，不进日志（v14 §9 #11）。

### 2.1 发送方日志：单调的 `events` rowid（§9 #1）

- 发送方日志 = 本机 `events` 表按 rowid 排序。rowid 是本机落盘顺序，也就是因果顺序：TLS 下暂存的事件只有证据到齐后才落盘。
- **单调**：`deleteThreads` 删掉 rowid 最大的若干行后，SQLite 会重用这些 rowid，按 rowid 传送的位置就会永久跳过新事件。处理办法：
  - 删除事务里把删除前的 `MAX(rowid)` 写进 kv `eventsRowidFloor`（只增）。
  - `Store` 打开时算出 `nextRowid = max(floor, MAX(rowid)) + 1`。
  - 之后所有 `INSERT INTO events` 都显式写 `rowid = nextRowid++`；回滚时 `nextRowid` 退回到语句前的值。
  - 每次插入没有任何额外语句。
- **日志身份**：kv `logId`，建库时随机生成，从不改变。接收方的位置只对同一个 `logId` 有效。发送方的库被换掉或重建后，`logId` 变了，接收方的位置作废，走 §2.5 的引导。

### 2.2 相关性：持久的 `thread_hosts`（§9 #2）

链路的两个方向有一个共同的「对端键」`peerKey`：TLS 链路是对端的 `hostId`，明文链路是对端的 host 名。它和 `events.origin_host` 的取值规则相同。

- **子 → Root**：只送本机起源的事件，即 `origin_host ∈ {本机名, 本机 hostId}`。明文与 TLS 规则统一：
  - 明文子 Host 以前会把从直连收到的别人的事件也推给 Root，现在不再这样做；那些事件由起源 Host 自己的上行链路送达。
  - 这一点与 TLS 下的现状一致。
- **Root → 子**：只送 `thread_hosts` 里有 `(thread_id, peerKey)` 的 Thread 的事件，并跳过 `origin_host` 等于该子 Host 的事件（不回送，§9 #7）。
- **`thread_hosts(thread_id, host, since)`**（WITHOUT ROWID，主键 `(thread_id, host)`）只由 Root 写。写入时机是在与事件同一个组提交里，`INSERT OR IGNORE`，并先查内存缓存，命中就不发语句：
  - `order.created` / `order.replaced`：写创建者 Host（`order.from.host` 的 peerKey）和父 Order 所在 Host。
  - 任何带指派的事件（`eventAssignments`）：写每个指派的 `targetHostId`。
  - 任何事件：写它的 `origin_host`（写过事件的 Host 是参与者）。
  - `since` = 让该 Host 变得相关的那个事件在 Root 日志里的 rowid。
- **实时推送与追赶用同一个相关性函数**：Root 实时扇出不再读内存 registry（§9 #2 的根因），改读同一份缓存。缓存按需从 `thread_hosts` 读入，LRU 上限 4096 个 Thread。
- **迁移**：协议 5 首次启动时，Root 一次性回填 `thread_hosts`。来源是 `origin_seq_max` 的 `(thread_id, origin_host)`，加上 `event_assignments` 关联到的事件里各指派的 `targetHostId`。`since` 取 0。回填后写 kv 标记，不再重复。

### 2.3 帧与位置（§9 #3、#4、#9、#17）

**实时帧**（发送方在出站闸门放行时）：

```
thread/events { events: env[], log?: { id, after, upTo }, joined?: [{ threadId, origins: [{ originHost, maxSeq }] }] }
```

- `after`：发送方此前已向该对端送完的位置（内存里的 `sentUpTo`）。
- `upTo`：本帧最后一个落盘事件的 rowid。
- 只含 live-only 事件（心跳等，不落盘）的帧没有 `log`：接收方直接应用，不影响位置，也不重试（§9 #9）。

**接收方位置**：`log_received(peer, log_id, pos)`（WITHOUT ROWID）。

- 内存里是 `received[peer]`。帧里的事件全部应用后（暂存进 `pending_events` 也算应用）推进。
- **落盘**：每 2 s 至多一次，有变化才写；另外在 `stop()` 时写一次。
  - 安全性来自「位置只可能落后于已提交的事件，不可能超前」：内存位置在事件所在组的同一同步步骤里推进；那个组在随后的微任务里提交，提交失败就 fail-stop 退出。而 2 s 定时器是宏任务，执行时组已提交。所以落盘的位置永远 ≤ 已提交的事件。
  - 崩溃后从较旧的位置重拉，已持有的事件按主键 `holds` 跳过，不写任何东西。
  - 所以 §9 #4 断电丢尾不会发生：丢的是接收方自己的事件和位置，接收方会从更旧的位置重拉；发送方从不认为某个位置「已送达」。
  - 实时帧因此每次提交不多一条语句。

**go-back-N**（§9 #3）：接收方处于 `live` 状态，收到 `log.id` 与 `log.after` 都等于自己位置的帧，才应用并推进到 `upTo`。其余情况：

- `after < pos` 且 `upTo ≤ pos`：重复帧，忽略。
- 其他（有缺口，或 `id` 不同）：丢弃整帧，转入**分页追赶**（§2.4），从自己的位置开始。

**应用失败的分类**（§9 #8）：

- **永久失败**：`RpcError`（来源校验、未知目标等确定性拒绝）、`event ID conflict` / `assignment ID conflict`、暂存容量已满。处理：记日志，计入健康指标 `replication.skipped`，越过该事件，位置照常推进。
- **可重试**：其他异常，例如 `SQLITE_BUSY`。处理：停止应用本帧余下的事件，不推进，2 s 后从当前位置分页追赶。
  - 同一位置连续失败 5 次，就把这个事件当作永久失败越过。
  - 分页里每个事件都带 `pos`，所以能精确越过一个事件。

**合法跳过也推进**（§9 #17）：被接收方校验后跳过的事件，也占一个位置；跳过和推进发生在同一个同步步骤。

### 2.4 分页追赶（§9 #10、#18）

追赶由**接收方驱动**，请求-响应天然限流：

```
log/page { id?, after }  →  { id, events: [{ pos, env }], upTo, done, joined? }
```

**发送方**：

- 读 `SELECT rowid, thread_id, origin_host, json FROM events WHERE rowid > ? ORDER BY rowid LIMIT 500`，按 §2.2 过滤。
- `upTo` 是扫过的最后一个 rowid：被过滤掉的行也算扫过，所以不相关的历史不会被反复扫。
- 字节上限 1 MiB：超过就截断本页，`upTo` 取最后一个放进页里的事件的 rowid。
- `done` 的含义是「扫到了日志末尾」。
- `joined`：`thread_hosts.since ∈ (after, upTo]` 且 `host = peerKey` 的 Thread，附上它们当前的 origins 摘要（§2.6）。
- **只读已提交的行**：页处理函数是一个宏任务（WS 消息），开始时没有打开的组（组在微任务里提交）。函数开头断言 `!store.inTransaction`；不成立就 `setImmediate` 推迟。处理过程只读，不开组。
- **切到实时**：回答 `done: true` 的那一页时，在同一个同步步骤里把该对端的链路状态设为 `live`、`sentUpTo = upTo`。之后才开始的组，发布时对该对端走实时推送，帧的 `after = sentUpTo`。
- **追赶期间**：对该对端不发实时的落盘事件（不排队，事件都在库里）；live-only 事件照发，不带 `log`。
- 对端再次请求 `log/page`（重新追赶），就把状态设回 `catchup`。

**接收方**：

- 在同一个同步步骤里应用整页，并把内存位置推进到 `upTo`。
- `done` 为 false 就立刻请求下一页；为 true 就进入 `live`。
- 响应与之后的实时帧走同一条 WS 连接，有序：响应先到，切换后的实时帧后到，`after` 正好接上。
- 请求失败（超时、断开）：保持位置，链路重连后重新开始。

**时机**：

- **子 Host（接收 Root → 子 方向）**：在 `host/ready`（TLS）或 hello 完成（明文）后发起第一次 `log/page`。
- **Root（接收子 → Root 方向）**：在同样的时机向子 Host 发起。
- 两个方向互相独立。

### 2.5 引导：没有位置，或 `logId` 变了

接收方发 `log/page { after: null, heldAt }`。`heldAt` 是接收方持有的、来自该对端起源的最新事件的 `at`。

- **接收方没有任何来自该对端的事件**（`heldAt = 0`）：新 Host、新链路，或回填前从未相关。发送方从日志末尾开始：
  - 回答 `{ upTo: MAX(rowid), done: true, events: [] }`。
  - 附上所有 `thread_hosts.host = peerKey` 的 Thread 的 `joined` 摘要，上限 500 个，按 `since` 倒序。
  - 接收方据此补洞（§2.6）。
- **其他情况**：发送方从末尾按 rowid 倒序找第一个 `at < heldAt − 10 min` 的行，从它开始分页。倒查是有界的：只覆盖那段时间窗口。
- **每对 `(peer, logId)` 只引导一次**；之后都按位置。
- 引导是唯一按时间猜的地方，只在升级、换库时走一次，丢不了东西：
  - 时间窗之前漏掉的事件，凡是属于双方都知道的 Thread，由 §2.6 的 origins 补洞覆盖。
  - 双方都不知道的 Thread，由 `joined` 摘要覆盖。

### 2.6 补洞：新加入的参与者与残余空洞（§9 #5、#6）

- **`joined` 摘要**：一个 Thread 在 Root 上新变得与某子 Host 相关（`thread_hosts` 新增一行），这一行所在提交发给该子 Host 的帧（或覆盖 `since` 的分页）带上该 Thread 的 `origins`（`origin_seq_max`）。
  - 加入点之前的事件，`rowid < since`，日志不会再送，所以这是**确定的空洞**。
  - 接收方对 `maxSeq` 高于自己已到达位置的 origin 立即 `pullThread`，复用现有的 `Replication.pullThread` 和 `thread/events-since`。
  - 这代替了今天子 Host 在收到 relay 时打的 dirty 标记。
- **残余空洞**：例如永久失败越过的事件，或明文下由别的 Host 起源、只走过直连的事件。保留 `persistentLag`：跨过一个 2 s 周期仍在才拉，避免 v13 修掉的瞬时空洞问题回来（§9 #6）。
  - 子 Host 向上行拉；Root 向 origin 所在的子 Host 拉（TLS 下只拉该子 Host 自己的 origin，`childPullSource` 不变）。
  - 没有空洞时 2 s 定时器只读一次 `lag()`（部分索引，空表）。

### 2.7 删除

| 删除 | 由什么代替 |
| --- | --- |
| dirty 集：`backfill`、`markBackfill`（4 处）、`saveBackfill`、kv `replicationDirty`/`backfill` | 子 → Root 日志从 Root 的位置续传 |
| `flushBackfill` 的 dirty 遍与 `askAhead` 遍、`Replication.askAhead`、`recentThreads`（如再无人用） | 同上；`pullLagged` 只剩补洞 |
| `thread/replication-state`（Root 的处理函数）、`Methods.replicationState` | 位置由接收方持有 |
| `thread/replication-hint`、`replicationHints`、`sendReplicationHints`、`replicationTouched` | 实时帧带 `after`，缺口由 go-back-N 发现 |
| `pullFromChild` 与子 Host 的 `thread/replication-dirty` | Root 作为接收方从子 Host 分页追赶 |
| `onHostEvents` 的「单个失败只记日志」 | §2.3 的分类 |
| `deliverReportToRoot` 的 dirty 标记 | Root 离线时照常抛 `report_pending`，重连后日志送达 |
| 直连投递时的 `markBackfill` | Root 回来后子 → Root 日志送达 |

保留：`thread/events-since`（补洞）、`pending_events` 因果暂存、`order/relay`（证明仍带创建事件，见 §4）、`persistentLag`/`pullThread`、直连的实时推送。

### 2.8 协议 5

- `PROTOCOL_VERSION = 5`。
- 新增方法 `log/page`。
- `thread/events` 增加 `log` 与 `joined` 字段。
- 删除 `thread/replication-state`、`thread/replication-hint`、`thread/replication-dirty`。
- 客户端（Customer、UI、SSE）帧不变，只改版本号。
- README 加「Upgrading to protocol 5」。

### 2.9 迁移阶梯 v3

- `log_received`。
- `thread_hosts`。
- kv `logId`：没有就生成。
- kv `eventsRowidFloor`：初值为当前 `MAX(rowid)`；这一步是幂等的。
- `thread_hosts` 的回填不在 schema 步骤里做，因为它需要解析 JSON。由 Root 在 daemon 启动时一次性完成，按 kv 标记只做一次。

## 3. 为什么更好

- **正确性有直接证据**：
  - 位置由接收方在事件之后推进，只会落后，不会超前，覆盖 §9 #4。
  - 缺口在帧到达时就被 `after` 发现（go-back-N），覆盖 §9 #3。
  - 相关性来自持久数据，覆盖 §9 #2。
  - rowid 单调，覆盖 §9 #1。
- **空闲为零**：没有每 2 s 的比对请求、提示帧、位置交换。没有空洞时，复制定时器只读一次空的部分索引。
- **写更少**：
  - 实时帧每次提交不多一条语句。
  - 位置每对端每 2 s 至多一行。
  - `thread_hosts` 每个 Thread、每个 Host 只写一次。
  - 与推送赛跑的拉取和结算写消失。
- **代码更少**：删去 §2.7 列的约 300–400 行，新增日志链路约 150–200 行。一套机制同时服务 Root 和子 Host 两个方向。

## 4. 不做（本轮）

- **`order/relay` 只带引用**：指派投递时，子 Host 可能还在追赶，创建事件还没应用。只带引用就需要「证据等待」，这个设计还没有。广播 relay 证明随目标数按 N² 增长（v14 代码评审 #5）的问题，单独评估「证明只带本目标的指派」是否可行：要看证明校验是否依赖整条事件的字节相等。不可行就记入下一轮。
- **L10b（`final-accepted` 只带引用）**：前提是有序日志，本轮做完后作为独立批次。时间够就本轮做，不够就下一轮。
- **直连日志化**：直连仍是 live-only。

## 5. 验收

**新增测试**：

- rowid 单调：删掉最新的 Thread 后，新事件的 rowid 大于删除前的最大值；重启后依然如此。
- go-back-N：接收方应用某事件时抛出可重试错误 → 不推进；随后从该位置分页，补齐，并且不重复。
- 永久失败越过并计数；同一位置连续 5 次可重试失败后越过。
- 追赶与实时切换不丢不重：并发写入下，子 Host 断开 → Root 写 N 个事件 → 重连期间继续写，最终子 Host 恰好持有全部相关事件，每个只应用一次。
- 断电模拟：接收方位置落后于已提交事件时重启，重拉，不重复写。
- 相关性来自持久数据：Root 重启后、子 Host 的 Agent 还没注册时，追赶仍送达该子 Host 的指派事件（§9 #2 的场景）。
- `joined`：已有 Thread 新指派到某子 Host，该子 Host 补齐加入前的历史。
- 空闲：链路空闲 10 s，零帧（心跳除外）、零写。
- `logId` 变化（换库）触发引导，不丢不重。
- 子 → Root 不回送；明文子 Host 不转发别人起源的事件。

**改写的测试**：`replication-lost-push`（改为：应用失败 → 不推进 → 重拉）、`replication-*`、`direct-links`、`tls-child`、`tls-bootstrap`、`stop-during-replication`、`causal-reorder`、`uplink-superseded`、`e2e`。

**性能与稳定性**：

- 多 Host 压测：7 个文件 × 4 路并行 × 3 轮，与 main 交错对照，负载 < 40。
- `perf-p99 --pages` 480 单，与 main 交错。

**门禁**：typecheck、全量测试、`routing:eval`、`authority-drill`、web check 与 build、`test:release`。

## 9. 独立评审（2026-12-09，`ecc:architect`，只读对码；4 CRITICAL / 10 IMPORTANT / 7 MINOR，全部采纳，**优先于 §2–§5**）

| # | 级别 | 发现 | 处置 |
| --- | --- | --- | --- |
| C1 | CRITICAL | 实时帧来自发布调用而不是日志：`order.replaced` 先落盘后发布、追加后失败未发布、`rootOnline` 晚于切换、`child !== from` 等过滤，都会让 `(after, upTo]` 里有从未发给该对端的行，接收方越过它们 | **实时帧改为按行构造**：`appendEvent`（含 `importPage`）把 `(rowid, thread_id, origin_host, json)` 记进本事务的行表；任何提交（组提交或独立事务）之后，在开闸**之前**，对每个处于 `live` 的对端，用与 `log/page` **同一个**相关性函数从这些行里选，组成 `{after: sentUpTo, upTo: 本次提交的最后 rowid}` 的帧。发布路径不再给 Host 链路发落盘事件（只发 live-only 事件，不带 `log`）。 |
| C2 | CRITICAL | 明文下 Root 没有暂存，回复先于创建到达时 `if (!meta) return` 静默丢弃并推进位置 | 「Thread 未知的非创建事件」在两种模式下都进 `pending_events` 暂存，依赖 `orderId`，创建落盘时由已有的 `dependentThreads` 重放；永不算作「已应用但未写」。补明文版 `causal-reorder`。 |
| C3 | CRITICAL | 发送方断电（NORMAL）后 `MAX(rowid)+1` 重用接收方已计入的 rowid | 干净关停标记：启动时把 kv `logClean` 置 0（随第一次提交落盘），`stop()` 最后置 1。启动发现不是干净关停：`eventsRowidFloor += 2^32`（rowid 是 64 位，不会耗尽），新行全部在任何可能已发出的 rowid 之上。不必换 `logId`。子 Host 断电后重用 `origin_seq` 与 Root 冲突是既有问题（与 v15 无关），按永久失败计数并记入 §4。 |
| C4 | CRITICAL | 引导的时间窗与「从末尾开始」会丢数据；`lag()` 看不到缺尾 | 删掉时间窗：每对 `(peer, logId)` 第一次（含协议 5 升级）从 rowid 0 起按相关性全量分页，接收方按主键跳过已持有的行（只读，不写）。只发生一次。 |
| I1 | IMPORTANT | 「RpcError = 永久」不对（证据未到的 `bad_identity`、改名后的来源校验）；暂存满/冲突是普通 Error | 显式错误码白名单：`event_conflict`、`assignment_conflict`、`pending_full`、`bad_source`（类型化错误，改造抛出点）；证据未到改为暂存。其余一律可重试。 |
| I2 | IMPORTANT | `!meta`/`stopped`/`seen` 的静默返回被当成已应用 | `recordEvent` 返回明确结果：`stored` / `staged` / `duplicate` / `rejected`（永久）；`stopped` 抛出（可重试）。只有前四种推进。 |
| I3 | IMPORTANT | 「响应先于实时帧」不保证（发送方 `send()` 先冲批、接收方 promise 在微任务里解析） | 接收方在页请求未完成期间**缓存**带 `log` 的帧；页应用后按 `after == pos` 依次重放，其余丢弃（再缺口就再分页）。 |
| I4 | IMPORTANT | `joined` 的补洞义务只在内存 | `origin_seq_max` 加 `known` 列（迁移 v3），`lag()` 用 `MAX(max_seq, known) > applied`；`joined` 写 `known`，拉取失败由 `persistentLag` 重试。`reachedOf` 不变。 |
| I5 | IMPORTANT | `thread_hosts` 键（名字/hostId）未规范 | 写入与回填都经 `host_identities` 规范成 hostId（TLS）；查不到绑定时存名字；相关性判断同时匹配对端的名字与 hostId。 |
| I6 | IMPORTANT | 父 Host 行可能错过（`linkedParent` 晚于创建才可解析） | 任何事件在 Root 上第一次解析出 `linkedParent` 时写父 Host 行。 |
| I7 | IMPORTANT | 缓存不随 savepoint 回滚 | 缓存只在提交后（after-commit）加入；回滚不影响。 |
| I8 | IMPORTANT | 回滚时回退 `nextRowid` 危险；`importPage` 是第二条插入路径 | 永不回退（rowid 空洞无害）；`importPage` 走同一个计数器。 |
| I9 | IMPORTANT | 页请求超时后链路一直停住 | 链路在线时由 2 s 定时器重试，每对端至多一个在途请求。 |
| I10 | IMPORTANT | 跨重连/被取代链路的状态未定义 | 发送方 `live`/`sentUpTo` 挂在 Peer 对象上，每条新连接从 `catchup` 开始；接收方忽略非当前 Peer 的帧与页；持久位置按 `(peerKey, logId)`。补被取代上行的测试。 |
| M1 | MINOR | 单个超过 1 MiB 的事件会造成空页 | 每页至少一个事件。 |
| M2 | MINOR | VACUUM 会重排 rowid | 写进不变量：`events` 不得 VACUUM（今天没有）；若将来加，必须同时换 `logId`。 |
| M3 | MINOR | 成本描述不准 | §3 改为：创建一单写 1–3 行 `thread_hosts`；缓存未命中多一次 SELECT；接收方每事件一次主键读。 |
| M4 | MINOR | 毒事件让链路停约 10 s | 接受并写明；`SQLITE_CONSTRAINT` 直接按永久处理。 |
| M5 | MINOR | 丢弃的帧里的 live-only 事件丢失 | 接收方总是应用帧里不带位置的 live-only 项，即使整帧的落盘部分被丢弃。实现上 live-only 项单独成帧（不带 `log`），自然满足。 |
| M6 | MINOR | 删除清单不全 | 加：启动时读 kv `replicationDirty`/`backfill` 的代码删除并删掉这两个键；`recentThreads` 删除；`deleteThreads` 删 `thread_hosts` 行并清缓存；rowid 单调后 `deleteThreads` 里为镜像/搜索水位做的钳制删除。 |
| M7 | MINOR | 暂存的持久性没问题（`stagePendingEvent` 是组内 savepoint） | 写进 §2.3。 |

**补充测试**（加入 §5）：发布顺序与 rowid 顺序不同（`order.replaced` 与它触发的取消）并在两帧之间断开；追加后未发布的替换；`rootOnline` 仍为 false 时子 Host 已 `live`；明文跨两个子 Host 的回复先于创建；发送方 WAL 尾丢失（不干净关停 → rowid 跳跃）；协议 5 升级时子 Host 停机期间的写入且子 Host 没有 Root 起源的事件；`done` 页与实时帧同一次冲刷；savepoint 回滚后的 `thread_hosts` 缓存；明文转 TLS 后名字/hostId 混合的 origin；Root 离线时 `joined` 拉取失败；被取代的子 Peer；链路在线时页请求超时；超过 1 MiB 的事件。

## 9.2 复审（同一评审者，只审 §9 的处置；4 个新 CRITICAL / 4 IMPORTANT / 4 MINOR）

C4、I2–I6、I8–I10、M1–M3、M5–M7 已收敛。新的 CRITICAL 都由 §9 的处置本身引起：

| # | 级别 | 发现 | 处置（下一轮第三次评审前写进正文） |
| --- | --- | --- | --- |
| R1 | CRITICAL | I7（缓存在 after-commit 才加入）与 C1（提交后、开闸前组帧）冲突：组帧时缓存还没有本次提交的新相关行，指派事件被漏掉而 `upTo` 已越过 | 缓存加入走「本事务待加入」列表，随 `ROLLBACK TO`/回滚丢弃；提交钩子第一步先并入缓存，再组帧 |
| R2 | CRITICAL | C2 的明文暂存做不到：`PendingEvents.validate` 要求 `eventHostId`；重放时用 TLS 证据规则会丢弃明文 `order.reported` | **改选另一条路**：明文子 Host → Root 仍送全部行（不只本机起源）。子 Host 的日志顺序就是它的因果顺序，回复不会先于它所持有的创建到达；Root 按主键跳过已持有的行。只在明文下多占带宽，TLS 不变。实时帧跳过本次提交里从上行收到的行（内存集合），追赶时照送 |
| R3 | CRITICAL | C2×C4：全量扫描重送的被裁剪 Thread 会填满 `pending_events`，挤掉 TLS 暂存 | R2 改道后不再暂存未知 Thread；另加 `deleted_threads` 墓碑（`deleteThreads` 写入）：墓碑 Thread 的事件（含创建）一律 `rejected`，防止全量扫描复活已删除的历史。升级前已裁剪的 Thread 没有墓碑：Root 侧按保留期再次裁剪（记入 §4 的已知行为） |
| R4 | CRITICAL | 干净关停标记与 rowid 跳跃在 NORMAL 下不持久，连续两次断电会重用 rowid | 每次启动、任何对端链路建立之前，在一次 `PRAGMA synchronous=FULL` 的提交里写 `{logClean=0, floor = max(floor, MAX(rowid)) + 2^32（仅在上次不干净时）}`，再切回 NORMAL（FULL 提交使它之前的 WAL 全部持久）；`stop()` 写 `logClean=1` 用 NORMAL 即可。测试连续两次断电 |
| R5 | IMPORTANT | 独立事务（含 `durably()`）没有提交后钩子 | `commitGroup`（`onGroupCommitted` 之前）与最外层 `transaction()` 都调 `onCommitted(rows)` |
| R6 | IMPORTANT | 日志帧会越过同组被闸门扣住的帧，顺序是偶然的 | 日志帧追加到 `releaseOutbox` 的队尾，明确为「同组其他帧之后」并写进不变量 |
| R7 | IMPORTANT | 行表须随 savepoint 回滚截断 | 照 `committed.length = queued` 的做法；回滚、提交失败、`lostWholeTransaction` 清空；加测试 |
| R8 | IMPORTANT | I4 改宽 `lag()` 谓词后部分索引失效 | 部分索引改为 `WHERE max_seq > applied OR known > applied` |
| R9 | MINOR | 大提交的实时帧没有字节上限 | 按 1 MiB 拆成 `after`/`upTo` 相接的多帧 |
| R10 | MINOR | 全量扫描为被过滤的行读 `json` | 先读 `rowid, thread_id, origin_host`，相关的再读 `json` |
| R11 | MINOR | 把所有 `SQLITE_CONSTRAINT` 当永久会掩盖 rowid 冲突 | rowid 主键冲突是不变量破坏 → fail-stop；只越过唯一索引冲突 |
| R12 | MINOR | 接收方帧缓存无上限 | 上限 256 帧，溢出即重新分页 |

**本轮结论**：两轮评审各出 4 个 CRITICAL，第二轮的 4 个都来自第一轮的处置。按 §0 的规则（「评审若再出 CRITICAL 而无法收敛，就停在 spec」），**本轮不实现 L10 完整版**。下一轮先把 §9/§9.2 的处置并入 §2 的正文，再派第三次独立评审；0 CRITICAL 才实现。实现时先做存储层（单调 rowid + 持久标记 + 行表钩子 + `thread_hosts`/墓碑），单独评审，再做链路层。
