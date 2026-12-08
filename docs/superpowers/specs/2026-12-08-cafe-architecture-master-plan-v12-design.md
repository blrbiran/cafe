# Cafe 架构演进总纲 v12（Round 96）

日期：2026-12-08。前篇：[v11](2026-12-08-cafe-architecture-master-plan-v11-design.md)（§10 实测与决定）、[Round 95 账本](../plans/2026-12-08-round-95-execution.md)。状态：草案 → 独立评审（§9，2 CRITICAL / 10 IMPORTANT 全采纳，§9 与 §2.9、§3 修订版优先于原文）→ 实现（阶段 A as built 见 §2.9）。

## 0. 用户拍板（2026-12-08，Round 96）

1. 优先级不变：性能 > 技术债少 > 算法好 > 好维护 > 代码量少；目标是整体最优、少人工干预；「代码减半」「100×」是方向不是硬限。
2. **断电安全暂不考虑**：保持 `synchronous=NORMAL`（v11 §10.4 的陈述不变）。
3. **下一个性能杠杆先测再定**：逐语句计页（本篇 §1），据此选杠杆（§2）。
4. **daemon 状态文件并入 SQLite**，按「每种状态一张表、内存不留副本」做（§3）。v11 §4 的「kv 整份 JSON + 写穿透缓存 + savepoint 撤销日志」作废。
5. 分支清理：`round-65-event-index`、`round-70-child-facts-experiment` 与 3 个已合入的 agent 工作树已删（提交 id 备份在 `.git/worktree-backups-2026-12-08/deleted-branches-round96.txt`）。
6. 本轮做完合并到 main 并推送。

## 1. 测绘：每次 COMMIT 写多少页（`scripts/sql-pages.ts`）

### 1.1 方法

`node:sqlite` 没有逐语句的脏页计数。工具在 `perf-p99` 的测量窗口里记录三个 daemon 连接上的全部写语句（SQL + 参数，事务控制语句也录），窗口开始时 `wal_checkpoint(TRUNCATE)` 后拷贝快照；事后在快照副本上关闭自动检查点重放：WAL 每个帧就是 COMMIT 写的一页，`frames = (walSize − 32) / (pageSize + 24)`。

- 原样重放：总帧数、每次 COMMIT 页数、各模板 CPU。
- 去掉一个模板（同样的分组）：这个模板给真实提交**多加**的页（组内共享的页只算一次）。
- 去掉一个索引：这个索引多加的页。
- `--pages-save=<dir>` 存下录制，离线比较候选 schema（场景脚本：同一录制、只改 setup）。

### 1.2 结果（`perf-p99` 全量：10k 历史、50 标签页、3 Host、480 单；main @ Round 95）

- 108,675 个写操作，4,428 次 COMMIT，101,754 帧 → **每次 COMMIT 23.0 页**。重放 CPU 里 COMMIT 占 ~75%（186 µs/次）；实际剖析里 `commitGroup` 的 COMMIT 是非空闲 CPU 的 16.5%，SQLite `run` 合计 26.7%。COMMIT 的成本 ≈ 页数（WAL 每帧一次写）。
- 每个事件插入实际写 **约 10 棵 B 树**：`events` 表、`event_id` 自动索引、`(thread_id, seq)` 唯一索引、`events_thread_origin_seq`、`events_order_seq`、`events_type_order_seq`（终答还有 `events_final_answer`），触发器写的 `events_totals` 与 `origin_seq_max` 各「表 + TEXT 主键自动索引」两棵。

| 模板（去掉它，同样分组） | 帧 | 占比 |
| --- | ---: | ---: |
| `INSERT INTO events …`（含触发器） | 41,654 | 40.9% |
| `INSERT INTO threads …`（新 Thread，≈20 页/个） | 22,258 | 21.9% |
| `UPDATE threads SET meta …` | 8,530 | 8.4% |
| `followup_projection_progress` upsert（**每个事件一次**） | 8,280 | 8.1% |
| `thread_participants` | 6,580 | 6.5% |
| `event_assignments` / `order_assignments` | 5,460 | 5.4% |
| `registry` + `kv registryVersion`（**Root 写了从不读**） | 4,279 | 4.2% |
| `journal_export` upsert（**同一组内同一 Thread 重复写**：3,040 次 / 1,120 个 Thread） | 2,088 | 2.1% |

| 索引（删掉它） | 帧 | 占比 |
| --- | ---: | ---: |
| `events_type_order_seq (type, order_id, seq)` | 8,507 | 8.4% |
| `events_thread_origin_seq`（唯一，去重所需） | 4,188 | 4.1% |
| `events_order_seq (order_id, seq)` | 4,091 | 4.0% |
| `threads_terminal_created` / `threads_status_created_id` / `threads_terminal_activity` | 2,443 / 2,198 / 2,097 | 2.4 / 2.2 / 2.1% |
| `threads_channel_activity` / `…_content_activity` / `…_channel_created_id` / `threads_created_id` | 1,750 / 1,750 / 1,444 / 1,428 | 1.4–1.7% |
| `threads_parent` / `threads_parent_order`（压测里没有子 Thread，仍每次插入都写） | 1,115 / 1,109 | 1.1% |

### 1.3 离线场景（同一录制，基线 95,722 帧、22.7 页/次）

| 场景 | 帧变化 |
| --- | ---: |
| 小表改 WITHOUT ROWID（13 张；实现时按评审 I5 去掉 `kv`/`registry`/`owner_delivery_data`，剩 10 张） | −7.7% |
| `events` 两个 order 索引合并为 `(order_id, type, seq)` | −8.0% |
| `threads` 去 5 个索引（上界） | −8.6% |
| 不写 registry | −4.3% |
| 不写 `journal_export` | −2.1% |
| 不写 follow-up 进度 | −8.1% |
| 以上合计（不含 follow-up） | −30.1%（15.9 页/次） |
| 合计 + follow-up | **−36.3%（14.5 页/次）**，重放 CPU −25% |

### 1.4 查询计划审计（机械）

全量测试中记录到的 310 条不同 SQL，逐条在快照上 `EXPLAIN QUERY PLAN`，按索引归类（附录 A 的方法，结果用于 §2.2/§2.3 的取舍）。改动后同样再跑一遍：**任何一条从索引查找变成全表扫描、或新增全表级排序，都算回归**；只允许在单个 Order/Thread 范围内（几十行）出现小排序。

## 2. 阶段 A：写放大（按 §1 的数据，逐项独立提交）

每项的门禁：对应测试 + §1.4 计划审计无回归 + `perf-p99 --pages` 页数下降；全部做完后整体做交错 A/B。

### A1. follow-up 结果在关单时从 `events` 算出，删除进度投影

现状：`projectFollowupEvent` 对**每个持久事件**读一次、写一次 `followup_projection_progress`（状态 JSON + 偏移），偏移对不上时放弃并交给每秒一次的 `recoverFollowupBatch` 定时器补扫；还有 `saveFollowupProjection`、`forFollowupProjection` 等。它是 Round 85 定下「`events` 是唯一读模型」之后仅存的一个带游标的派生投影。

而 `followupOutcome` 只在一种情况下非空：当前 Order 以 `failed` 关闭、它的路由为空、此前有一轮 `done` 的终答（`outcomeFor`）。Web 也只在 `status === "failed" && outcome.orderId === meta.orderId` 时显示（`web/src/outcome.ts`）。

新做法：
- 记录一个 `order.closed` 且 `status = failed` 的持久事件时（同一位置、同一事务），从 `events` 读本 Thread 可能改变状态的事件——`type IN ('order.created','order.replaced','order.routed','order.closed','order.final-accepted')` 或 `type IN ('order.replied','order.overridden') AND final = 1`——按 seq 顺序用**原来的纯函数** `applyFollowupEvent` 折叠，再 `outcomeFor(state, meta, true)`。单元测试（`followup-outcome.test.ts`）继续覆盖折叠语义。只读到能改变状态的事件，所以一个 Thread 再长也只读它的 Order 级事件（每个 Order 4–6 行）。
- `order.created` / `order.replaced` 时把 meta 上的 `followupOutcome` 去掉（旧投影在这一步同样会清掉：新 Order 让 active 换人）。
- 删除：`followup_projection_progress` 的读写、`recoverFollowupBatch`、daemon 的 1 秒定时器与游标、`Store.saveFollowupProjection`、`ThreadRows.getFollowupProgress/saveFollowupProgress/forFollowupProjection`、`deleteThreads` 里的那条 DELETE。
- **一次性迁移**（daemon 启动，持写者租约；kv `followupAtClose = 1` 标记）：对 `status = 'failed'` 且没有完整进度行（无行或 `complete = 0`）的 Thread 按新做法算一次并写 meta；之后 `DROP TABLE followup_projection_progress`。普通 `new Store()` 不迁移。
- 指标：每个事件少一次读一次写；关单（failed）多一次有界读。

### A2. `events` 索引：`(type, order_id, seq)` + `(order_id, seq)` → `(order_id, type, seq)`

§1.4：`events_type_order_seq` 的 14 条查询全部带 `thread_id = ? AND order_id = ? AND type = ?`，新索引同样是等值查找加 seq 倒序；`events_order_seq` 的 3 条（一个 Order 的全部事件 / 终答 `ORDER BY seq`）变成「按 order_id 取出、在几十行内排序」。迁移：`CREATE INDEX IF NOT EXISTS events_order_type_seq …; DROP INDEX IF EXISTS events_type_order_seq; DROP INDEX IF EXISTS events_order_seq;`（同一事务，旧 home 一次性建索引，10k 事件约百毫秒级）。

### A3. `threads` 索引：部分索引替代全量索引

- `threads_parent`、`threads_parent_order` 改为部分索引 `WHERE parent_thread_id IS NOT NULL`（查询都带 `parent_thread_id = ?` 或 `IN (…)`，SQLite 认为它蕴含 `IS NOT NULL`）。顶层 Thread 的插入不再写这两棵树。
- `threads_terminal_created (terminal, created_at, thread_id)` 与 `threads_terminal_activity (terminal, last_activity DESC, thread_id)` 换成：
  - `threads_open_created (created_at, thread_id) WHERE terminal = 0`：`terminal = 0` 的扫描（开着的 Thread）走它；只含开着的 Thread，小而热。
  - `threads_closed_activity (last_activity DESC, thread_id) WHERE terminal = 1`：`recentThreads`（全部开着的 + 最近活跃的已关闭）改写为两段 `UNION ALL`，开着的那段走 `threads_open_created`。开着的 Thread 的活动刷新不再改它。
  - `terminal = 1` 的修复扫描（`finalReplyAt IS NULL` 等，按 `(created_at, thread_id)` 游标）走 `threads_created_id` 并过滤（绝大多数 Thread 是已关闭的，过滤率高）。
- 保留：`threads_status_created_id`（按状态筛选列表，罕见状态不能退化成扫描）、`threads_created_id`、`threads_channel_*` 三个（列表、频道活动、观察者摘要各有主查询）。
- 每个新 Thread：11 棵树 → 8 棵；关闭：terminal 两棵各一删一插 → open 删一、closed 插一。

### A4. 小表 WITHOUT ROWID

TEXT/复合主键的行表在 SQLite 里是「rowid 表 + 主键自动索引」两棵树，每次写两份。以下表的行都小、只按主键访问、没有任何代码用它们的 rowid（`grep rowid` 只在 `events`）：`events_totals`、`origin_seq_max`、`thread_participants`、`event_assignments`、`order_assignments`、`kv`、`registry`、`channel_stats`、`search_indexed`、`replication_cursor`、`owner_delivery_data`、`agent_sessions`、`search_backfilled_threads`。

- 新 home 直接按 WITHOUT ROWID 建。旧 home 一次性重建：一个事务里 `CREATE TABLE x__new … WITHOUT ROWID; INSERT INTO x__new SELECT … FROM x WHERE <主键列> IS NOT NULL; DROP TABLE x; ALTER TABLE x__new RENAME TO x;` 再建原有二级索引。`legacy_alter_table = ON` 期间做（触发器体里按名字引用 `events_totals`/`origin_seq_max`，重命名时不改写）。主键为 NULL 的行在 rowid 表里是合法的、在 WITHOUT ROWID 里不合法：丢弃并记日志（这些表的主键在代码里从不为空，出现即为旧缺陷的残留）。
- 判断「已迁移」：`sqlite_master.sql` 以 `WITHOUT ROWID` 结尾。每张表独立迁移，中途失败下次启动续做。
- `threads`、`events` 不改：`events` 的 rowid 是镜像与搜索追赶的游标；`threads` 行大（meta 数 KB），WITHOUT ROWID 会让行溢出到额外页。
- 迁移在 `Store.initialize()`（与现有的 ALTER 同一处）；Connector CLI 若先于 daemon 打开新版本也会做，事务内完成、幂等。

### A5. registry：Root 不写，子 Host 合并写

`registry` 表与 `kv registryVersion` 只有一个读者：非 Root 的 daemon 启动时用它恢复远端 Agent 的快照，连上 Root 后整体重同步（`daemon.ts` `loadRegistry` 只在 `!isRoot` 分支）。而每次 Agent 接单/完成都改 `activeOrders`/`status`，触发一次 `saveRegistry`。

- Root：不持久化 registry。
- 子 Host：收到 Root 快照时写一次；增量合并为「最多每 2 秒一次」的整份快照（版本号与记录在同一事务里，所以缓存始终自洽；崩溃时缓存更旧，只会让重同步多拉一些）；`stop()` 时同步写最后一次。
- `saveRegistry` 的 `changed/removed` 增量接口随之删除。

### A6. `journal_export`：追加路径不再写

镜像用的文件路径就是 `threads.meta.file`（`startJournal` 迁移时就按它遍历）。追加只在内存 `mirrorFiles` 里记（无数据库写）；镜像查找顺序：内存 → `threads` 行的 `meta.file` → 旧 `journal_export` 行（Round 95 之前的 home）。`deleteThreads` 照旧删旧行。顺带修掉 Round 95 的瑕疵：`mirrorFiles` 只在 COMMIT 后才更新，同一组里同一 Thread 的每个事件都 upsert 一次。

### A7. 不做（量过）

- 跨回调分组、`synchronous=FULL`、关闭自动检查点：v11 §10 已否决。
- `threads` 改 WITHOUT ROWID：行大，溢出页更多。
- `lastSeq`/`nextOriginSeq` 的 `MAX` 查询：都是一次覆盖索引查找（2–3 µs），换成 `origin_seq_max` 点查没有差别。

### A8. 预期

页数 −30% 以上（§1.3 的合计场景），COMMIT CPU 随之下降；另外每个事件少 2 条语句（follow-up 读写）、每次 Agent 状态变化少 2 条写。整体吞吐预期 +5–10%，以交错 A/B 为准。

### 2.9 阶段 A as built（与上文的差异，按提交顺序）

- **A6** `6ad9e55`：追加与导入只记内存；镜像查找：内存 → `threads.meta.file`（带 `fileThreadId` 校验）→ 旧 `journal_export` 行 → **该 Thread 第一个事件所在日期的 `threadFile`**（评审 I6：事件先于 Thread 行提交、其间崩溃，`9dc6c2a`）。`threadHealth` 删除（产品无调用方，它的「有文件」判据正是 `journal_export` 行；隔离计数仍在 `eventsMetrics`）。
- **A5** `9efe5b4`：Root 不写；子 Host 2 秒合并 + 停止时写整份快照；增量写接口删除。Root 启动时一次性清掉旧缓存（评审 minor，随 A4 提交）。
- **A2** `83f668c`：`(order_id, type, seq)`。计划审计发现两条「本 Order 最后终答 `ORDER BY seq`」退化为走 Thread 的 `(thread_id, seq)`，改 `ORDER BY +seq` 走 `events_final_answer`；评审 I3 再找出三条原本就走 Thread 的（`creation` 的 `type IN`、`replacementOf`、带 thread 过滤的 `deliveryEvidence`），同样 `+seq`（`8f0b1b0`）。审计规则按 I3 收紧：等值前缀变短、或只剩 `sqlite_autoindex_events_2 (thread_id=?)`，都算回归（`query-plans.test.ts` 钉住）。
- **A3** `4890002` + `8bfc592`：如上；`recentThreads` 按评审 I4 拆成两条语句（开着的在前由代码保证，不依赖复合 SELECT 的输出顺序）。`terminal = 1` 的修复分页实测走 `threads_created_id`、无 TEMP B-TREE（`startup-scan.test.ts` 钉住），评审 I4 担心的「选部分索引 + 每页排序」未发生。
- **A4** `be35370`：10 张表（去掉 `kv`、`registry`、`owner_delivery_data`：值可能是整份 JSON，WITHOUT ROWID 叶子只能就地放约 1 KiB）。旧 home 的重建只由 daemon 在持写者租约时调用（评审 I5），普通 `new Store()` 不重建；Store 在 daemon 接上日志之前的消息先缓存、接线时补写。计划审计：这些表上的语句全部不变或变为主键查找。
- **A1** `22edf8f`：按评审 I1/I2 修正——迁移对**所有** `failed` Thread 重算（不看进度表，停在偏移不一致却标 complete 的也覆盖）；地址回退到 Thread 自己记录的地址（`recordedAddresses`）；行离开该 failed Order（含状态离开 `failed`，如迟到的 `order.routed`）即清除；过滤用 `final_answer = 1`。折叠读的是整个 Thread 的 `(thread_id, seq)` 范围，只在 failed 关单时发生。
- **另修（§4 C1）** `3a7e7de`：`team-sessions`「routes to: <team>」偶发的真因是产品缺陷——追问的「上一轮回答者」用 `reply.at < closedAt`（毫秒），而最后一个回答在同一回调里同步关单、与 `closedAt` 同毫秒，被排除；两人广播时最后回答的人几乎总被漏掉，追问只发给另一个人。改为在折叠里给关单后的回答打 `late` 标记，`turnResponders` 按事件顺序判断（旧行回退到时间、同毫秒算关单前）。修复前 18 次并行压测失败 2 次，修复后 18/18。

## 3. 阶段 B：daemon 状态并入 SQLite（修订版，采纳评审 C1/C2/I7–I10）

### 3.1 现状（`supervisor.ts`、`services/roster-book.ts`、`team-paths.ts`）

| 文件 | 内容与键 | 写法 | 坏文件时今天的行为 | 「文件存在」是否是状态 |
| --- | --- | --- | --- | --- |
| `baristas.json` | `BaristaSpec[]`：普通 Barista 按 `dir`、团队按 `rosterDir` 各一项，**同一目录可同时出现两种** | 整份重写（无 fsync） | 忽略（`restore` 的 catch） | 否 |
| `baristas.runtime.json` | `RuntimeEntry[]`，按 **pid** 去重（活着的 worker + 正在退出的写权限 worker，同一 dir/slot 可有两项） | 整份重写 | 记一条 skipped，继续 | 否 |
| `team-write-scopes.json` | `RosterWriteScope[]`，**有序**，同一 (roster, member) 可同时有 stale TUI 项与新项，读者用 `find` 依赖顺序 | 整份重写 + fsync | 构造函数抛错 → `index.ts` 记「supervisor unavailable」，daemon 继续 | **是**：`bootstrapRosterWriteScopes` 见文件存在即返回 |
| `team-sync.json` | `Record<rosterDir, TeamSyncState>` | 整份重写 + fsync | `syncStates()` 抛错，调用方各自 catch | 否 |
| `team-sync.dropped.json` | 归档数组（只追加） | 读出全部 + 追加 + 重写 | 解析异常向上抛 | 否 |
| `team-relocations.json` | `{ pending?, relocatedRoots: Record<from, to> }` | 整份重写 + fsync | 构造函数抛错（同 write-scopes） | 否 |
| `teams.json` | `TeamRecord[]`，按 `rosterKey` 唯一 | `persistRosterFile`（fsync 文件与目录） | 空书、`loaded = false` | **是**：`loaded` = 读到过一份（空数组也算） |
| `team-path-grants.json` | `PathGrant[]`，`grantId` 唯一（`randomUUID`），列表顺序即创建顺序 | 临时文件 + rename，0600 | 抛错 | 否 |

只有 daemon 进程读写这些文件（CLI 经 `/api/team-paths`；`tests/fixtures/supervise.ts` 在独立进程里跑一个 Supervisor，它是那个 home 唯一的写者）。

### 3.2 表（每种状态一张表）

键只用代码里**真正唯一**的东西；没有天然唯一键的有序集合用位置键，整份在一个事务里重写（这些集合都是成员数量级）：

| 状态 | 表 | 形状 |
| --- | --- | --- |
| baristas.json | `state_barista_specs(pos INTEGER PRIMARY KEY, value TEXT NOT NULL)` | 有序列表 |
| baristas.runtime.json | `state_barista_runtime(pid INTEGER PRIMARY KEY, value TEXT NOT NULL)` | 按 pid（评审 C1） |
| team-write-scopes.json | `state_team_write_scopes(pos INTEGER PRIMARY KEY, value TEXT NOT NULL)` | 有序列表（评审 C1） |
| team-sync.json | `state_team_sync(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID` | 映射，键 = rosterDir |
| team-sync.dropped.json | `state_team_sync_dropped(at INTEGER NOT NULL, value TEXT NOT NULL)` | 只追加（rowid 表，追加 = 一次插入，不再整份重写） |
| team-relocations.json | `state_team_relocated_roots(key, value) WITHOUT ROWID` + kv `teamRelocationPending` | 映射 + 单值 |
| teams.json | `state_team_rosters(key TEXT PRIMARY KEY, value TEXT NOT NULL)` | 映射，键 = rosterKey |
| team-path-grants.json | `state_team_path_grants(pos INTEGER PRIMARY KEY, value TEXT NOT NULL)` | 有序列表（保持列出顺序） |

映射表的 value 可能是整个 `TeamSpec`/`TeamRecord`（KB 级），所以除 `state_team_sync`、`state_team_relocated_roots`（值小）外都用 rowid 表。实现为一个 store 领域模块 `store/daemon-state.ts`：`list(table)` / `replaceList(table, values)` / `map(table)` / `replaceMap(table, record)`（按差异 upsert/delete）/ `put` / `delete` / `append`，语句只发不开事务（与其它领域模块同一规则）。

### 3.3 读：数据库是唯一副本，缓存只是「上次读到的结果」

评审 I7：`RosterBook.view` 每次路由读多次、`syncStates()` 每次注册都读，纯 SQL + JSON.parse 会让热路径变慢。规则（对 RosterBook 与 `syncStates` 同样适用）：

- 缓存 = 上一次**在没有打开事务时**从 SQL 读到的结果；
- 拥有者的每个写函数在写**之前**丢掉缓存；
- 事务打开时的读直接走 SQL、不填缓存（读到自己未提交的写是对的；回滚后缓存本来就是空的）。

这样缓存永远等于某个已提交的数据库状态，不需要撤销日志，也不依赖 fail-stop。其余状态（写权限、搬迁、specs、runtime、grants）不在热路径，直接 SQL、不缓存。

### 3.4 写：每次写同步提交，副作用在提交之后

- 新增 `Store.durably(fn)`：没有事务时 = `transaction(fn)`（同步 COMMIT）；在一个打开的组里且处于组的深度 0（两个单元之间）时，先 `commitGroup()`（闸门随之提前打开，「COMMIT 后才出站」不变），组提交失败则**抛错**（评审 I8：测试里 `onFatal` 不退出进程，不能让随后的 spawn/kill 发生）；在 savepoint 或非组事务的 body 里调用则抛错（调用顺序错误）。
- Supervisor、RosterBook、grants 的每处持久写都走 `durably`，所以写完返回时已提交——与今天「`writeAtomic` 返回时已落盘」同一时序，随后的 spawn/kill 不变。
- 合并为一个事务的（今天两步之间没有副作用、却分两次写文件的）：搬迁的「写权限 + 搬迁记录」（`finishRelocationScopes` + `saveRelocationState`）、`dropTeamRecords` 的「归档 + specs + sync 状态」、`markRosterTuiReservationsStale`+相应 sync 写。其余（如 restore 的 `commitRosterWriteScopes` → `startTeam`（spawn）→ `save` → `writeSyncStates`）保持今天的分步顺序，不宣称比今天更原子（评审 I8）。

### 3.5 迁移（一次性，daemon 启动，持写者租约）与坏文件

- 每个文件单独迁移，kv `stateFile:<name> = migrated` 标记；**沿用该文件今天的坏文件行为**（评审 C2）：baristas.json 坏 → 视为空并把文件改名 `.corrupt-<ts>`（今天就是忽略）；runtime 坏 → 同上并记 skipped；teams.json 坏 → 空书、`loaded` 为假（同今天）并改名；write-scopes / relocations / team-sync / grants 坏 → **不迁移、文件留在原处**，Supervisor 构造照旧抛错（daemon 记「supervisor unavailable」继续运行），直到人修好文件——写权限是防止两个写者重叠的安全数据，不能静默变空。
- 好文件：写入表 → 文件改名 `<name>.migrated`（保留不删）。
- 「文件存在」语义改为 kv：`rosterWriteScopesBootstrapped`（迁移了一份 write-scopes 文件，或 bootstrap 跑过）、`rosterBookLoaded`（迁移了一份 teams.json，或 RosterBook 第一次持久化）。
- `migrateSyncState`（v4-32 旧版本状态在读时迁移、不回写）保持：读时迁移，下一次写存 version 2（评审 I10）。

### 3.6 持久性（评审 I9，如实陈述）

今天 `writeAtomic(…, true)` 与 `persistRosterFile` 会 fsync；并入 `cafe.db` 后按 `synchronous = NORMAL`：进程崩溃不丢已提交数据，断电/内核崩溃可能丢最后若干次提交——与事件同一等级（用户已拍板暂不考虑断电安全）。Root 对 Host 的 roster CAS 确认也随之降到同一等级。权限：`cafe.db` 位于 0700 的 home 下（grants 文件今天 0600）。

### 3.7 测试与进程拓扑（评审 I10）

- 在运行中 daemon 的 home 上另建 Supervisor 的测试（`headless-dialog-observation`、`team-relocate`）传 `daemon.store`。
- `tests/fixtures/supervise.ts`（独立进程）自开 Store 并持写者租约。
- RosterBook「保存失败时内存保留」与测试里覆写 `persist` 模拟磁盘满的用例：改为让 `durably` 抛错的等价注入。
- 直接读写状态文件的测试改用测试辅助 `readState/writeState(home, name)`。
- 新增：迁移（好文件 → 表 + `.migrated`；坏文件按 §3.5 各自行为）、合并为一个事务的写在中途抛错时两张表都不变、`durably` 在组里先提交组、在 savepoint 里抛错。
- 门禁：`team-*`、`supervisor*`、`v4-31-running-roster`、`team-relocate`、`team-sync-recovery`、`team-path-*` 全绿；多 Host 4 路并行与 main 对照；perf-p99 交错 A/B 不退化（§3.3 的缓存）。

### 3.8 第二轮评审（只评 §3，`ecc:architect`，2 CRITICAL / 8 IMPORTANT，全部采纳，优先于 §3.1–§3.7）

| # | 发现 | 处置（实现以此为准） |
| --- | --- | --- |
| C1 | §3.3 的缓存只在拥有者自己写时失效，看不到其它写者（同一 home 上第二个 Supervisor、测试辅助直接写表） | 缓存键 = `DaemonState.epoch`（**任何**状态写、以及 `durably` 回滚时 +1）+ `PRAGMA data_version`（其它连接的提交）；两者都没变才用缓存。不再需要「写前丢缓存」 |
| C2 | 坏文件：team-sync 是读时报错（不是构造时）、grants 只影响外部路径相关操作、漏了 `team-sync.dropped.json`；「不迁移」等于读到空表 | kv `stateFile:<name>` 记 `migrated` 或 `corrupt:<原错误>`；对 corrupt 的状态，**每次读**都抛原来的错误，抛错位置与今天一致；只有 write-scopes 与 relocations 在构造时抛。运行中修好文件要到下次启动才生效（写进 handoff） |
| I1 | 「事务打开时不用缓存」在热路径上等于没有缓存（组一直开到微任务） | 只在 `durably` 的 `fn` 执行期间（Store 标志）不用缓存；组里不会有未提交的状态行（状态写只走 `durably`，它先提交组） |
| I2 | RosterBook 的 `delete` 只改内存、事后 `save`；非持久 `put` 失败时内存保留 | `deleteMany(keys)` 一次 `durably`；`put` 持久化失败 → 记日志并返回 undefined（不再通知/广播）——行为变化，测试改写 |
| I3 | `loaded` 与写权限的「文件存在」标记不精确 | `loaded` 只在 `load()` 时读一次 kv；写权限表的**每次**写都置 `rosterWriteScopesBootstrapped` |
| I4 | 写权限/搬迁的内存副本被就地修改后再保存 | 不留副本，读走 §3.3 缓存并返回拷贝；每个方法只取一次、构造下一状态、`durably` 写入 |
| I5 | `markRosterTuiReservationsStale` 与 sync 写之间有副作用 | 不合并；只合并搬迁的「写权限 + 搬迁记录」与 `dropTeamRecords` 的「归档 + specs + sync」（后者顺带修掉今天「归档写了、随后抛错」的半写） |
| I6 | 进程退出回调里的写可能晚于 Store 关闭 | Supervisor 的写在 Store 关闭后记日志并跳过；事件回调里的写 catch 并记日志 |
| I7 | 很多测试无 daemon 构造 Supervisor | `store` 可选：不传时 Supervisor 在该 home 自开并在 `stopAll` 后关闭（它是该 home 唯一写者）；与运行中 daemon 同 home 的测试传 `daemon.store` |
| I8 | 映射表按主键顺序会改变 restore 的先后（写权限先到先得） | 映射表用 rowid 表、`ORDER BY rowid`（upsert 不改 rowid，等于 JSON 对象的插入顺序） |
| minor | runtime 非法 pid、grants 签名、busy_timeout、after-commit 顺序、直接读文件的测试 | 迁移跳过非法 pid 并记日志；grants 改传 Store；陈述 busy 等待；陈述 `durably` 会同步跑 after-commit 队列；测试改用 `readState/writeState` |

### 3.9 阶段 B as built（`6f75b76` + `20027b4`）

按 §3.8 实现。与 §3.8 的差异与补充：
- `SupervisorOptions.store` 可选：daemon 传自己的 Store；独立构造（测试、`tests/fixtures/supervise.ts`）时 Supervisor 自开该 home 的 Store、迁移该 home 的状态文件、在 `shutdown` 结束时关闭。与运行中 daemon 共用 home 的测试传 `daemon.store`。
- `save()`/`saveRuntime()`（快照、常在进程回调里写）失败时记日志不抛（评审 I6）；其余状态写失败照旧抛给调用方。
- `RosterBook` 只依赖窄接口 `RosterStore`（架构边界测试：服务不得引入 `store.ts`）。
- 4 路并行多 Host 压测发现一个回归并修复：子 Host 连接后的 `setImmediate` publish 可能在 daemon 停止后读 roster 表（「statement has been finalized」未捕获异常）。修复：publish 在 `stopped` 后返回；Store 关闭后缓存读返回最后读到的值。
- 测试：`tests/helpers.ts` 的 `readState/writeState/hasState` 以原文件名与 JSON 形状读写表；新增 `daemon-state.test.ts`（列表/映射/顺序、`durably`、缓存失效——变异验证过）、`state-files.test.ts`（迁移与逐文件坏文件行为）。
- 未做：`proc/atomic.ts` 保留（`runtime-probes.json` 缓存仍用它）。

## 4. 阶段 C：其余（时间允许，按优先级）

1. `team-sessions`「routes to: <team>」在本轮第一次全量里又失败一次（144 ms，断言失败而非超时）：先复现与定位（`superpowers:systematic-debugging`），是测试竞争就修测试，是产品缺陷就修产品。
2. Identity/Teams 服务化（v9 S4/S5）：阶段 B 之后重测依赖数；≤15 才拆。
3. `perf-p99 --pages` 作为常驻工具写进 handoff 的「性能对比」流程。

## 5. 明确不做 / 等人

- 不改：协议语义、TLS 信任、授权规则、用户可见文案。
- 等人：断电安全（用户暂不考虑）。

## 9. 独立评审（2026-12-08，`ecc:architect`，只读对码，全部采纳）

| # | 级别 | 发现 | 处置 |
| --- | --- | --- | --- |
| C1 | CRITICAL | §3.2 的键不唯一：runtime 按 pid、写权限有序且可重复、specs 普通与团队可同目录 | §3.2 改为 pid 键 / 位置键 + 整份重写 |
| C2 | CRITICAL | §3.4 对坏文件的描述不对；「文件存在」本身是状态 | §3.1 列逐文件行为；§3.5 沿用各自行为 + kv 标记 |
| I1 | IMPORTANT | A1 迁移漏掉「停在偏移不一致却标 complete」的 Thread | 对所有 failed Thread 重算（§2.9） |
| I2 | IMPORTANT | A1 不完全等价：地址时机、无 close 的状态变化、`final` 列、成本描述 | 地址回退、离开 failed 即清除、`final_answer`、如实写成本（§2.9） |
| I3 | IMPORTANT | 计划审计规则有盲区（`creation` 等走 Thread） | `+seq` 修三条，规则收紧并写进测试（§2.9） |
| I4 | IMPORTANT | 部分索引的分页可能每页排序；`recentThreads` 复合查询顺序不保证 | 实测无排序并钉住；拆成两条语句（§2.9） |
| I5 | IMPORTANT | 三张表行不小；重建不应在 CLI 的 Store 里跑；测试断言要改 | 去掉三张；只由 daemon 调用；断言已改（§2.9） |
| I6 | IMPORTANT | 导入路径与 `threadHealth`；事件先于 Thread 行的崩溃窗口；`fileThreadId` 校验 | `threadHealth` 删除；按首事件日期推出文件；加校验（§2.9） |
| I7 | IMPORTANT | §3 无缓存会让路由/注册变慢 | §3.3「上次已提交读结果」缓存规则 |
| I8 | IMPORTANT | `commitNow` 失败语义、非组事务、与中途 spawn 冲突 | §3.4 `durably` 的三种情形与合并清单 |
| I9 | IMPORTANT | 持久性下降未陈述 | §3.6 |
| I10 | IMPORTANT | 测试与进程拓扑 | §3.7 |
| minor | MINOR | A5 Root 留着旧缓存；RosterBook 位置与 persist 注入；grants 权限与函数签名；§1.3 计数 | 已处理 / 写进 §3.6–§3.7 / 更正 |

## 10. 实测

### 10.1 阶段 A 交错 A/B（`perf-p99` 全量：10k 历史、50 标签页、3 Host、480 单；main ↔ round-96 阶段 A，3 对；外部负载 4–6）

| 对 | 臂 | 单/秒 | 往返 p50 | 往返 p99 | snapshot p50 | RSS MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | main | 101.0 | 103.8 | 161.9 | 161.6 | 444 |
| 1 | A | 109.9 | 93.8 | 142.8 | 164.9 | 436 |
| 2 | main | 102.7 | 101.8 | 157.9 | 173.0 | 447 |
| 2 | A | 110.9 | 95.1 | 142.7 | 151.6 | 420 |
| 3 | main | 102.6 | 101.6 | 154.4 | 166.4 | 465 |
| 3 | A | 112.1 | 95.5 | 145.6 | 155.5 | 439 |

三对方向一致：吞吐 +8–9%，往返 p50 −6–10%，p99 −6–12%。`--pages`：写页 101,754 → 75,299（−26%），COMMIT 次数 4,428 → 3,025（Root 不再为 registry 单独提交）。

### 10.2 全部做完后（阶段 A + 评审修正 + 阶段 B）交错 A/B（同上形状，3 对；外部负载 13–15，噪声较大）

| 对 | 臂 | 单/秒 | 往返 p50 | 往返 p99 | snapshot p50 | 列表 p50 | RSS MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | main | 98.6 | 107.6 | 194.2 | 161.6 | 167.5 | 452 |
| 1 | round-96 | 105.5 | 99.0 | 164.8 | 153.8 | 149.9 | 436 |
| 2 | main | 95.1 | 109.1 | 179.4 | 173.0 | 159.7 | 447 |
| 2 | round-96 | 105.8 | 98.0 | 182.8 | 163.2 | 151.8 | 426 |
| 3 | main | 96.0 | 108.3 | 167.0 | 179.3 | 159.0 | 454 |
| 3 | round-96 | 110.1 | 98.3 | 173.1 | 153.7 | 144.9 | 428 |

吞吐 +7–15%，往返 p50 −8–10%，p99 在噪声内（一降两升），snapshot/列表 p50 −5–11%，RSS −4%。阶段 B 不退化。

`--pages` 最终：写语句 108,675 → 71,137（−35%），COMMIT 4,428 → 2,930（−34%），写页 101,754 → 64,908（−36%），每单写页 212 → 135。剩下的页几乎都是功能本身需要的：事件行与其去重/查询索引（45%）、新 Thread 与关单（38%）。

### 10.3 量过、不做

- WAL 自动检查点阈值 1000 / 4000 / 16000 页：交错 2 轮，差异在 2–3% 噪声内（COMMIT 的成本不在检查点）。
- UI WebSocket 的帧合并：Round 94 的 `batchedFrames` 已覆盖所有 WS 连接（UI 在内），没有现成杠杆。

## 附录 A：计划审计的做法

1. 用 `NODE_OPTIONS=--import <preload>` 跑全量测试，preload 包一层 `DatabaseSync.prototype.prepare`，把每条不同的 SQL 追加到文件。
2. 对每条 `SELECT/UPDATE/DELETE/INSERT … SELECT`，在 `perf-p99` 的快照上执行 `EXPLAIN QUERY PLAN`，基线与候选 schema 各一次，逐条比较。
