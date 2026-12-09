# cafe：`threads` / `events` 索引裁剪 —— 测量与结论

> #319，Round 100。目标：删掉或合并索引，减少每次 COMMIT 写的页数。每一项改动都要有读路径上的理由。判定线：最好的组合每次 COMMIT 至少少写 5% 的页，且热路径（列表、恢复、复制、搜索）的读计划不退化，才做成 `schemaV5`。
>
> **结论：不做。** 读路径不退化的组合，最好也只少写 4.6%（C1 + FA′，19.67 → 18.77 页/COMMIT）。能过 5% 的组合（C1+C2 −5.1%，C1+C3+FA −6.5%）都会让某条热路径退化：要么多出整段 temp B-tree 排序，要么改变复制或产品语义。本轮不写 `schemaV5`，产品代码不变。见 §4、§5。

## 1. 方法

- **录制**：与 Thread 行拆分那份 spec 用的是同一份录制（`node scripts/perf-p99.ts --pages-save=<dir>`）。480 个 Order，1 个 Root + 2 个子 Host，Root 快照里有 10,000 条历史 Thread，分在 5 个 channel。3 条 trace，3,230 次 COMMIT。
- **基线**：63,538 帧，**19.67 页/COMMIT**，回放 0 错误。
- **工具**：`node scripts/pages-scenarios.ts <dir> --indexes`（本轮新增的模式）。每个方案先在快照副本上跑 `setup`（`DROP INDEX` / `CREATE INDEX`，不计页），再原样回放录下的写操作，帧数由 `sql-pages.ts compare` 计算。回放是确定的，机器负载只影响 ms，不影响页数。下面只报页数。
- **读计划**：在快照 0 的副本上做 `EXPLAIN QUERY PLAN`，不跑 ANALYZE（产品也不跑）。`threads` 的读查询直接取自 `pages-scenarios.ts` 的 `READS`（schema 3 与 schema 4 的索引集合相同）。`events` 的读查询逐条抄自 `order-facts.ts`、`store.ts`、`store/replication.ts`。
- **Web**：`packages/web` 里没有 SQL。Web 的 API 走 `server.ts` 的处理函数，最终调用的是 `store.threads.list / listIn / ...`，所以按下面的 daemon 查询计入。

本录制里的写操作形状：每个 Order 约 6 个事件（created、delivered、acked、replied、closed，偶有 failed），全部是本机 origin。没有 heartbeat，没有子 Thread。`threads` 的 UPDATE 每次都同时改 `last_activity` 和 `content_activity`（1,288 次也改 `status`，79 次不改）。

## 2. 索引 → 查询

每行写的是计划里实际用到该索引的读查询。“自动索引”指的是表约束带出的索引，不在本轮裁剪范围内，列出来是为了说明其余读查询落在哪里。

### 2.1 `threads`

| 索引 | 用到它的查询（调用方） | 单独删掉省下的页 |
|---|---|---|
| `sqlite_autoindex_threads_1`（PK） | `get`、`isCurrentOrder`、`currentOrderIds`、`write` 读旧行、`threadCreatedAt`、`threadFile`、`mirrorFileOf`、`count`（covering）、`listByParticipant`（按 participant 子查询逐个查 PK，再排序）、搜索的 channel join、孤儿 participant 清理 | — |
| `threads_created_id (created_at DESC, thread_id DESC)` | `list` / `list` 游标 / `list status=done`（Web `/api/threads` 不带 channel 时，`server.ts:890`；`daemon.ts:7530`）、`page`（participant 回填）、`stale`（清理）、`all`、`terminalPage` / `reportedWithoutFinalReportPage`（schema 4 一次性修复）、`search` 回填页 | −2.2% |
| `threads_channel_created_id (channel, created_at DESC, thread_id DESC)` | `listIn(channel)`、`listIn(channel, status)`（Web 带 channel 的列表 `server.ts:890`；`daemon.ts:7530`；`channelThreads` 的 `exists` 判断） | −2.2% |
| `threads_channel_activity (channel, last_activity DESC)` | `listInByActivity`（`channelThreads`：channel 页，按活动时间倒序，`daemon.ts:2083`）、`refreshChannelTimes`（删除、换 channel、时间回退时）、`channelHasAny`（covering）、`hasOpenIn` | −2.9% |
| `threads_channel_content_activity (channel, content_activity DESC)` | `listInByContentAfter`（observer digest 的前进页，`daemon.ts:604`）；`listInByActivity({content:true})` 目前没有调用方 | −2.9% |
| `threads_open_created (created_at, thread_id) WHERE terminal = 0` | `openPage` / `openPage` 游标（启动恢复的 keyset 页）、`list status=routing/delivering/working`、复制 `recentThreads` 的 open 部分（扫这个小集合，再按活动时间排序） | −2.6% |
| `threads_closed_activity (last_activity DESC, thread_id) WHERE terminal = 1` | 复制 `recentThreads` 的 closed 部分（`askAhead` 的“最近活动过的已关闭 Thread”，limit 500） | −1.9% |
| `threads_failed_created` / `threads_cancelled_created`（partial） | `list` / `listIn` 带 `status='failed'`/`'cancelled'`（字面量）、`statusPage('failed')`（follow-up 一次性切换） | −0.1% / 0.0% |
| `threads_children (parent_thread_id, created_at DESC)`（partial） | `listByParent` / 游标、`childrenForParents`（loose） | 0.0%（本录制没有子 Thread） |
| `threads_children_order (parent_thread_id, parent_order_id, created_at DESC)`（partial） | `listByParentOrder`、`childrenForParents`（exact） | 0.0% |
| （不用索引） | `unansweredClarifications`、`channelStatsFromTable` / `channelOutcomesFromTable`（重建与测试 oracle）、`journal files`：全表扫描，都不在热路径上 | |

### 2.2 `events`

| 索引 | 用到它的查询（调用方） | 单独删掉省下的页 |
|---|---|---|
| `sqlite_autoindex_events_1`（`event_id` PK） | append 前按 id 查旧行、`seqOf`、`readEventsAfter` 锚点、`existingEventIds`、`findEventById`、`replication.holds`、`getOrderAssignment` 的 join | — |
| `sqlite_autoindex_events_2`（`UNIQUE(thread_id, seq)`） | `lastSeq`、`readEventsFromSeq`、`readEventsPage` / 隐藏 heartbeat 计数、`readEventsSince`、按类型取最新事件页、`findLastEvent`、`followupEvents`、`openingOrderBody`、`hasEvents`、镜像 `threadRowsAfter`、`mirrorFileOf` 首事件、`clarificationAnswer`、`childClosed`、删 Thread | — |
| rowid | 镜像 `rowsAfter`、搜索追赶（`rowid > ?`） | — |
| `events_order_type_seq (order_id, type, seq)` | `order-facts`：`creation`、`delivery`、`deliveryEvidence`、`reportExists`、`clarificationQuestion`、`overridden`；`readOrderResultMarkers` 的 `reported` / `closes`；`readOrderClose`（UNION 左半）；`readOrderEvents`（UNION 左半，只用前缀 `order_id`，恢复时重新 arm 最新 Order） | **−5.9%** |
| `events_thread_origin_seq (thread_id, origin_host, origin_seq)`，UNIQUE，partial | `nextOriginSeq`（每次本机 append，covering 的 MAX）、导入时的 `nextOriginSeq`、复制拉取 `eventsSince`、`origin_seq_max` 触发器里的补洞追赶、`buildOriginAppliedIfNeeded`；另外它本身就是 `(Thread, origin, 位置)` 的唯一性约束 | **−5.8%** |
| `events_final_answer (thread_id, order_id, final_answer, at DESC, seq DESC) WHERE final_answer = 1` | `finalReply`、`latestFinalReplyByTime`（digest、`full=1` channel 页、子 Thread 关闭说明）、`readOrderResultMarkers` 的 `final`（covering） | −1.7% |
| `events_previous (previous_order_id)`，partial | `replacementOf`、`readOrderClose` / `readOrderEvents` 的 UNION 右半 | 0.0% |

## 3. 候选

| 代号 | 改动 | 读路径方案 | 读计划（改后） | 判定 |
|---|---|---|---|---|
| **C1** | 删 `threads_channel_activity`，与 content 索引合并 | `channelThreads` 改成按 `content_activity` 排序（游标也换成 `contentActivityAt`）；`refreshChannelTimes`、`hasOpenIn` 改走 `threads_channel_created_id`，仍然只扫这一个 channel 的范围（今天也是范围扫描：`MAX(COALESCE(...))` 本来就用不上索引的有序性）；`channelHasAny` 用 content 索引做 covering | 若查询改成按 content 排序，计划和今天完全一样（范围 seek，最后一项 `thread_id` 用 temp B-tree，今天就有）。若查询不改，会变成整个 channel 一次 temp B-tree 排序，所以查询必须改 | 计划不退化，但**改了产品语义**：#261 特意让 channel 列表按 `lastActivityAt` 排（“list ordering and card time stay truthful”，`daemon.ts:6141`），只有 digest 用 content。−2.9% |
| C2 | 删 `threads_channel_created_id` | `listIn(channel)` 改走 `threads_created_id`，每行回表检查 channel | 规划器会选 `threads_channel_activity` 加**整个 channel 的 temp B-tree 排序**。强制走 `threads_created_id` 的话没有排序，但要走过所有更新的、别的 channel 的 Thread，逐行回表；channel 越小越慢（10 万条里只有 10 条的 channel 要扫 10 万行）。这是 Web 列表的热路径 | 拒绝。−2.2% |
| C2′ | 删 `threads_created_id`，全局列表改为按 channel 的 k 路合并 | 每个 channel 一条 `LIMIT n`，在 JS 里合并（或者写成 `UNION ALL … ORDER BY`） | SQL 写法：temp B-tree；JS 合并：要读 channel 数 × n 行。`page`、`stale`、`all`、搜索回填、修复页也都要改 | 拒绝（热路径要读的行数成倍增加，改动面大）。−2.2% |
| C3 | 删 `threads_closed_activity` | 复制 `recentThreads` 的 closed 部分改成按创建时间（`threads_created_id`，过滤 `terminal = 1`） | 计划仍走索引、没有排序。但语义从“最近**活动**过的已关闭 Thread”变成“最近**创建**的”。一个运行很久、刚刚关闭的 Thread，只要后面又创建了 500 条，就不在 `askAhead` 的集合里了；如果它的 close 推送丢了，就再也查不出来（关闭之后没有后续事件，`pullLagged` 也触发不了） | 拒绝（复制的正确性退化）。不改查询的话是整表扫描加 temp B-tree。−1.9% |
| FA | 删 `events_final_answer` | 查询加上 `type = 'order.replied'`（只有这一种类型会设 `final_answer = 1`，见 `event-columns.ts:104`） | `finalReply`：在 `events_order_type_seq (order_id, type)` 上按 seq 倒序走，遇到第一条 final 就停，没有排序。`latestFinalReplyByTime`：要读出该 Order 的全部回复，再做 temp B-tree 排序。`markers final`：今天已经有 temp B-tree。代价是要走过最后一条 final 之后的所有非 final 回复，而且每行都要回表 | 有界但真实的退化：Round 91 建这个索引，就是为了不走 Order 的历史。−1.7% |
| FA′ | 把 `final_answer` 并进 `events_order_type_seq`，作为末尾列 `(order_id, type, seq, final_answer)` | 同 FA，但 `final_answer` 的判断在索引里完成，非 final 的回复不用回表 | 与 FA 相同；按时间取最新的那条，仍然要对该 Order 的回复做 temp B-tree 排序。升级时要在全部 events 上重建一次这个索引 | 比 FA 好，但仍是“seek 一行”变成“走一段”。−1.7% |
| 其他 | `threads_failed_created`、`threads_cancelled_created`、`threads_children*`、`events_previous` | — | — | 在本录制里每个 ≤ 0.1%，删掉会让罕见状态和子 Thread 的读回到扫描。不值得 |
| 不碰 | `events_order_type_seq`、`events_thread_origin_seq`、`threads_open_created`、`threads_created_id` | 删掉就会退化成按 Thread 扫描（order-facts、append 的 MAX、复制拉取）或扫描整个历史（启动恢复、全局列表）；`events_thread_origin_seq` 还是唯一性约束 | 见 §2 | 不是候选 |

几点补充：

- **events 上没有可合并的。** 两个大索引（各约 5.9%）的主键前缀不同，各自都是热路径唯一能用的索引；`UNIQUE(thread_id, seq)` 和 `event_id` 主键是表约束，不重建表就去不掉。重建表（例如改成 `WITHOUT ROWID PRIMARY KEY(thread_id, seq)`）会动到 rowid 追赶（镜像、搜索），超出“删 / 合并索引”的范围。
- **把 events 索引改成 partial 没有收益。** 本录制里没有 heartbeat；`order.acked` 占事件的 19%，可是同一个 Order 的事件在一次提交里本来就落在同一个叶子页上。而且 `readOrderEvents` 要读 Order 的所有类型，排除任何类型都会让它不完整。
- **heartbeat 对 C1 的影响。** heartbeat 只推进 `last_activity`；在今天的 schema 里，一次 heartbeat 写行只会动 `threads_channel_activity` 这一个二级索引。不过 live-only 的 heartbeat 本来就不写行（`noteLiveActivity`）。所以有 heartbeat 的录制可能让 C1 的收益比 2.9% 大一些，但 C1 改产品语义这个问题不变。

## 4. 测量结果

`node scripts/pages-scenarios.ts <dir> --indexes`。基线：63,538 帧，3,230 次 COMMIT，19.67 页/COMMIT。

| 方案 | 帧 | 相对基线 | 页/COMMIT |
|---|---:|---:|---:|
| drop `threads_channel_activity`（C1） | 61,692 | −2.9% | 19.10 |
| drop `threads_channel_content_activity` | 61,692 | −2.9% | 19.10 |
| drop `threads_open_created` | 61,871 | −2.6% | 19.16 |
| drop `threads_created_id`（C2′） | 62,165 | −2.2% | 19.25 |
| drop `threads_channel_created_id`（C2） | 62,150 | −2.2% | 19.24 |
| drop `threads_closed_activity`（C3） | 62,313 | −1.9% | 19.29 |
| drop `threads_children` / `threads_children_order` | 63,538 | 0.0% | 19.67 |
| drop `threads_failed_created` | 63,448 | −0.1% | 19.64 |
| drop `threads_cancelled_created` | 63,538 | 0.0% | 19.67 |
| drop `events_order_type_seq` | 59,762 | −5.9% | 18.50 |
| drop `events_thread_origin_seq` | 59,861 | −5.8% | 18.53 |
| drop `events_previous` | 63,538 | 0.0% | 19.67 |
| drop `events_final_answer`（FA） | 62,449 | −1.7% | 19.33 |
| fold final_answer into `events_order_type_seq`（FA′） | 62,476 | −1.7% | 19.34 |
| **C1 + FA′**（读计划不退化的最好组合） | 60,630 | **−4.6%** | 18.77 |
| C1 + FA | 60,604 | −4.6% | 18.76 |
| C1 + FA + failed | 60,516 | −4.8% | 18.74 |
| C1 + C3 | 60,470 | −4.8% | 18.72 |
| C1 + C2 | 60,308 | −5.1% | 18.67 |
| C1 + C3 + FA | 59,383 | −6.5% | 18.38 |

每个索引的代价基本可以相加：一个二级 b-tree 每次提交大约多写一页（每 1% ≈ 0.2 页/COMMIT），和 Thread 行拆分那份 spec 的结论一致：页数跟着“碰了几棵 b-tree”走，与行宽无关。

## 5. 结论

- **不做 `schemaV5`。** 读计划不退化的最好组合是 C1 + FA′，−4.6%（19.67 → 18.77 页/COMMIT），低于 5% 的线。而且这两项本身也不是零代价：
  - C1 推翻了 #261 定下的“channel 列表按 `lastActivityAt` 排”；
  - FA′ 把“seek 一行”换成“走一段 Order 回复”，`latestFinalReplyByTime` 还会多一次小的 temp B-tree 排序。
- 能过 5% 的组合都退化了热路径：
  - C1 + C2（−5.1%）：带 channel 的列表要么对整个 channel 做 temp B-tree 排序，要么在小 channel 上扫描整个创建索引；
  - C1 + C3 + FA（−6.5%）：复制的“最近活动过的已关闭 Thread”集合会漏掉刚关闭的长寿 Thread，再加上 FA 的退化。
- 写放大的大头仍在 `events` 上（占全部页数的 43%）。它的两个大索引各自是热路径唯一能用的索引，其中一个还是唯一性约束。要在这里再省页，得改 `events` 表本身的布局（重建表），或者减少每个 Order 的事件数 / 提交数。这不是删索引能解决的。
- 如果以后要单独做 C1，先要有产品决定：channel 页改按内容活动排序。还要一份带 heartbeat 的录制，看它在真实负载下到底省多少。

## 6. 复现

```
node scripts/perf-p99.ts --pages-save=$DIR            # 录制
node scripts/pages-scenarios.ts $DIR --indexes        # §4 的表
node scripts/pages-scenarios.ts $DIR --indexes --only='drop threads_channel_activity,C1+FA'
```

§2 和 §3 的读计划：在快照 0 的副本上，对每条查询执行 `EXPLAIN QUERY PLAN`（不跑 ANALYZE）。`threads` 用 `READS`（`pages-scenarios.ts --plans` 用的也是这个列表）；`events` 用 §2.2 列出的语句；对每个候选，先执行它的 `setup` 再看计划。
