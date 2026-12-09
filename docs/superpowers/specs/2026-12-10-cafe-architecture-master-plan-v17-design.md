# Cafe 架构演进总纲 v17（Round 103）

日期：2026-12-10。前篇：[v14](2026-12-09-cafe-architecture-master-plan-v14-design.md)、[v16 合订本](2026-12-09-cafe-log-shipping-v16-design.md)（已实现，协议 5 / schema v6）。状态：草案 → 独立评审（§9）→ 实施（as built 与实测见 §10）。

## 0. 用户拍板（2026-12-10，Round 103）

1. 优先级不变：性能 > 技术债少 > 算法好 > 好维护（该提的公共方法要提） > 代码量少；「代码减半」「100×」是方向不是硬限。
2. **产品形态选 C（半自动）**：版本协商、显式迁移状态、可观测性、资源上限、切换前回退都按产品化设计；跨代升级允许**一次停写 + 人工确认**；零接触自动升级不是卖点，不进本轮。
3. 本轮按 agent 建议的次序继续：先做手动删除的语义（上一轮建议、用户本轮确认），再做 L10b 与 relay 只带引用，然后按功能切片拆 `daemon.ts`；性能以 COMMIT 与长历史热路径为主。
4. 本轮全部做完后本地合并 `main`、推送 `origin main`（本轮一次性授权）。
5. 需要等人的事项：本轮不阻塞，记入 handoff，下一轮继续。

## 1. 本轮基线（2026-12-10，main @ `047ece3`，对码）

### 1.1 规模

Git 跟踪的 TS/TSX：

| 范围 | 行数 |
| --- | --- |
| `packages/daemon/src` | 26,096 |
| — `daemon.ts` | 7,813 |
| — `store.ts` | 2,844 |
| — `supervisor.ts` | 1,833 |
| — `server.ts` | 1,563 |
| `packages/cli/src` | 8,835 |
| `packages/web/src` | 7,800 |
| `packages/protocol/src` | 3,538 |
| `packages/pi-extension/src` | 2,110 |
| `packages/connector/src` | 1,480 |
| `tests/`（345 个文件） | 43,643 |

### 1.2 已知的下一批杠杆（v14 §10 / handoff Round 102）

- 主线程忙碌时间：`commitGroup` 37% + SQLite `run` 43%（以 COMMIT 为主），读约 2%。**下一个杠杆是 COMMIT 本身**，不是读 worker。
- v16 第二阶段已完成「按接收方位置的日志传送」，复制空闲时零帧零写；拉补路径已删除。
- 恢复投递已改为「路由就绪即投递」，等待表无计时器。

## 2. 方法

四路只读测绘（`daemon.ts` 职责、存储与热路径、测试重复、产品化缺口），与代码对码后按「性能 > 技术债 > 算法 > 维护 > 行数」排序。每项改动写清：替代的是哪条规则、退场条件、以及测量的方法。本轮不重开已由用户否决的项（Thread 行拆分、索引裁剪、participants 改键、L11 读 worker、全局 100× 验收）。

**确定性写页门禁**（`node scripts/pages-gate.ts run --orders=120 --breakdown`，Round 103 基线=main `047ece3`）：

- 21,853–23,258 frames、1,987 commits、1,400 events；**193.8 pages/Order**、16.6 pages/event、11.7 pages/commit。
- 模板：`INSERT INTO events` 42.2%、`INSERT INTO threads` 20.5%、`INSERT INTO search_index` 14.4%、`UPDATE threads SET meta…` 10.4%、`thread_participants` 6.6%、`agent_events` 3.9%、`event_assignments` 3.1%、`channel_stats` 2.6%。
- `--batch=1,4,8`：193.8 → 138.5（−28.5%）→ 103.2（−46.7%）pages/Order。**提交次数**是主要成本（COMMIT 1.33 ms/次，占 replay CPU 的绝大部分）。

## 3. 设计

### 3.A 删除原因：手动删除是终局，保留期裁剪可修复（schema v7，已实现）

v16 把墓碑做成「删除位置快照 + 时间门控」，两种删除行为相同：别的 Host 有新活动时会把完整历史修复回来。用户问「手动删除的对话是不是不应该修复回来」，结论：**是**。用删除意图区分，不加开关。

- `deleted_threads` 增加 `reason`（`retention` | `manual`）与 `orders`（手动删除时的 Order id 集合，JSON 数组）。
- **保留期裁剪**：行为不变（本地省空间，不是不要内容）；新活动经 `log/prior` 修复回完整历史。
- **手动删除**：`Store.tombstoned` 对 `orders` 里的 Order 一律拒绝（与到达时间、时钟无关）；`historyPassesTombstone` 对手动墓碑恒为 false，修复历史也带不回来；`pruneTombstones` 只裁剪 `retention` 行；删除之后新建的 Order 照常建 Thread，只带删除后的内容。
- 迁移：v6 → v7 的既有行一律 `retention`（它们此前遵守的就是裁剪语义）。
- 增长边界：手动墓碑不随保留期裁剪，每个手动删除一行（外加每 origin 一行位置快照）；数量由人的删除次数决定，不是由历史规模。接受这一点，换取「删除永不复活」；若将来需要，可按「删除时年龄」之外的条件（例如所有相关 Order 都早于视界且无对端持有）再议。
- 验收：`tests/log-tombstone-reason.test.ts`（7 条：记录、迟到行拒绝、新 Order 重建、裁剪墓碑按期删除、重启后仍生效、v6→v7 迁移、daemon 真实入口）。原有 `log-tombstone` / `log-orphan` / `log-join` 全绿。

### 3.B 已接受答案只带引用（L10b，协议 6，已实现）

`order.final-accepted` 原先整份复制被接受回复的 `text`/`attachments`（TLS 每单每副本约 1.2 KB）。v16 的有序日志提供了 L10b 的前提：同一发送方的行按 rowid 顺序到达，被接受的回复一定先于它落盘。

- **线上与库里**：`{ agentId, assignmentId, replyEventId }`，`text`/`attachments` 变为可选（只有旧行有）。
- **读侧水合**：`Store.hydrate(env)` 在 `text` 缺失时按 `replyEventId` 主键点查回复行，返回带正文的视图；`hydrateAll` 批量。所有 `events` 读取入口（`readEventsFromSeq`、`readOrderEvents`、分页、`readEventsAfter`、`readMatchingEvents`、`readNewestEvent`、`findLastEvent`、搜索追赶）都经过它。**daemon 写路径**（`writeRecordedEvent`）把水合后的视图交给 `updateMeta`/`consumeRecordedEvent`/live 推送，日志写 `raw`。
- **客户端**：出站事件已经是水合的，客户端代码不改。
- **证明匹配**：`matchesAcceptedReply` 在决策不带 `text` 时只比较 agentId/assignmentId（旧行仍逐字比较）。
- **搜索**：索引回复行本身，引用行不重复索引。
- 验收：`tests/final-accepted-reference.test.ts`（3 条：本地行无正文但五处读者有正文、跨 Host 复制的引用行在另一侧水合、旧行原样可读）。

### 3.C 删除派生表 `events_totals` 与其触发器（schema v8，已实现）

`events_totals_ai/ad/au` 三个触发器在每次事件插入/更新/删除时 upsert 派生表。确定性门禁实测 **−6.04% pages/Order**（23,258 → 21,853 frames），replay CPU 每 120 单约 28 ms。只服务两个 loopback 健康值（`/api/metrics`、`/api/health.quarantined`），而 `/api/metrics` 没有任何轮询者。

- 删除表与三个触发器；`eventsMetrics()`/`quarantinedCount()` 改为对 `events` 的按需聚合（全表扫描，只在人工打开的 loopback 路由上）。
- 写路径每事件少一条语句；`deleteThreads` 少一条 DELETE。
- 退场条件：若将来有轮询者需要这两个值，加一个增量投影（每 Thread 一行、随删除维护），而不是回到每事件触发器。
- 已知的小浪费（不改）：schema v1 仍创建 `events_totals` 与触发器，全新 Home 会在同一次打开里先建后由 v8 删除。迁移阶梯的规则是「不改旧级」，一次性的几条 DDL 不值得为它破坏这条规则。
- 同批：`listByParticipant` 的 `IN (subquery)` 改为 `EXISTS`（10k Threads：55.9 ms → 1.8 ms，计划由排序变成 creation 索引 seek + LIMIT 停止）；`query-plans.test.ts` 新增钉住该计划的用例。
- 验收：`event-totals`（旧 oracle 保留，改为按需聚合的对账）、`schema-v6`/`schema-ladder`/`without-rowid`/`metrics` 更新；`gate:pages` 通过（−6.04%，门槛 +1%）。

### 3.D 拒绝的杠杆（实测数据）

- **提交合并放大（`queueMicrotask` → `setImmediate`/2 ms 定时器）**：门禁 `--batch=4` 显示 −28.5% 页，但分组要在任何可长等待之前提交，否则 `BEGIN IMMEDIATE` 会持写锁跨 LLM 路由（最长 10 s），并抹掉「路由中」可见窗口。**不做**；提交次数已由 Round 93 的「同一回调一提交」定形。
- **Thread 行拆分 / 索引裁剪 / participants 改键**：前两轮已实测否决（+1.8–2.9%、−4.6%、−3.3%），不重开。
- **读 worker（L11）**：读占主线程 2%，worker 仍需主线程多轮，不做。

### 3.E 产品化（形态 C）缺口与最小补齐

审计（四路之一，对码）结论：协议拒绝、schema 阶梯、`cafe update` 的协议门禁与自动回滚都在；缺的是 **升级前备份、持久迁移状态、健康页的 schema 与迁移字段、迁移感知的 update 校验、运维指标（磁盘/积压年龄/提交延迟）、以及一份如实的 stop-write → backup → migrate → verify → rollback 手册**。

本轮实现：

1. `/api/health` 增加 `schemaVersion`（当前库版本）与 `store.migration`（本次打开是否跑了阶梯步骤、从哪个版本到哪个版本）。
2. `cafe update apply` 在停写后、切换符号链接前，把 `cafe.db`、`cafe.db-wal`、`cafe.db-shm`（存在时）复制到 `backups/<version>-pre-update/`，写 `backup.json`（时间、发行版、Home），逐文件核对大小，不完整则中止升级。
3. `cafe daemon status` 打印 schema 版本；`cafe update rollback` 在目标版本 schema 低于当前库时拒绝，并打印备份路径。
4. README 增加「Upgrading cafe.db schema」手册：停写、备份、升级、验证、回退（含「已产生新写入后只能向前修复」）。

不在本轮：磁盘水位、提交延迟直方图、积压年龄（需要新的采样器，另立小 spec）。

### 3.F `daemon.ts` 功能切片（本轮只做低风险第一刀）

审计给出八刀：查询/视图（低风险）→ 名册/团队（中）→ Root/子链路（中）→ 投递/等待表（中高）→ Host 身份/入会（中，安全敏感）→ 事件入口（高，COMMIT 所在）→ 恢复（高）→ 创建/路由（最高）。

本轮只做「查询/视图」的前置：把 `explicitDecision` 里每请求重建最多 7 次 `TeamView` 的问题收敛为**一次快照**（`const view = this.teamView()`），并抽出 `isOpenStatus` 替换 9 处手写谓词（`daemon.ts` 6、`mirrors.ts` 2、`protocol/src/index.ts` 2 处 same-file 使用）。移动整块方法留待下一轮，因为查询/视图的依赖面（tracking、metas、mirrors、registry 各一份）需要先定义 `ViewDeps`。

### 3.G 测试夹具收敛（B1–B3）

审计确认 345 个文件里**没有真正的断言重复**（同输入/同前置/同承诺/同观察），可减的是夹具层：

- B1 重启夹具（已做）：`tests/direct-links.test.ts` 里手写的 `restartableRoot`（24 行）改用 `harness/pair.ts` 的共享实现，调用处改为 `root.current().daemon` / `root.restart()`。其余 8 个文件的重启块本轮**不动**：它们各自带不同的配置（端口、timing、TLS），逐文件迁移的风险大于收益，且 `recovery-delivery`/`held-redelivery` 已是重启投递的守卫；留待做 `daemon.ts` 切片的轮次顺带。
- B2 CLI runner（**推迟**）：`cli.test.ts` 的 `cafe`/`cafeEnv`/`cafeAsync`/`cafeAsyncIn` 与 `cafe-runner.ts` 的 async 版只在「HOME 与 CAFE_HOME 分开」「阻塞事件循环」两点上有差异；合并需要新的同步版本 + 逐调用点核对 env，本轮时间用于性能与产品化切片，不做。记录在案，不声称已减行。
- B3 TLS 夹具（已做）：删除零引用的 `caAgent`；`tls-runtime-renewal`/`tls-renew` 的两份 leaf 读取器合并为 `tls-helpers.ts` 的 `servedLeafPem`/`servedLeafFingerprint`（仍用非 keep-alive 连接：池化连接会在服务端换证书后看到旧 leaf）。
- B5（已做）：`sse-slow-reader-baseline` 的 96×64 KiB 突刺降到 8 帧（断言不变，每轮少约 5.5 MiB）。

每批单独提交，测试数与断言数不变。B1/B3/B5 合计净减约 50 行、每轮少约 5.5 MiB 的合成负载。

## 4. 下一轮（本轮不做）

1. **relay 只带引用**：直连仍是 live-only，没有顺序保证，需要「投递等待证据」设计（与 `pending_events` 同机制）。
2. `daemon.ts` 查询/视图整块抽取（ViewDeps）与投递/等待表抽取；名册切片同时消掉路由里的 7 次 TeamView 重建。
3. `order/relay` 证明的 N² 体积（广播时每目标一份）。
4. 运维指标：磁盘水位、提交延迟、积压年龄、WAL 大小。
5. 升级手册演练（真实停写 + 备份 + 回退），需要用户在自己的机器上做一次。

## 9. 独立评审（2026-12-10，`ecc:architect`，只读对码）

（评审结果与处置见 §9.1，评审前已按用户「尽量多做」的委托实现了 §3.A–§3.C、§3.F 的一小部分与 §3.G 的一部分；评审针对设计与实现是否一致、是否有 CRITICAL 行为差异。）

### 9.1 处置（Round 103，`ecc:architect` 只读对码；2 CRITICAL / 1 IMPORTANT / 5 MINOR，全部采纳并已修，`77bac62`）

| # | 级别 | 发现 | 处置 |
| --- | --- | --- | --- |
| 1 | CRITICAL | §3.A：**第二次删除会覆盖手动墓碑** —— 重建后的 Thread 再删一次时，`ON CONFLICT` 写入新的 `reason`/`orders`，而旧的 Order id 已不在 `events` 里，于是从集合中消失；保留期裁剪重建的 Thread 还会把 `manual` 降级成 `retention`。旧历史随后经 `log/prior` 复活 | `manual` 变为**粘性**（`reason = manual OR 已有 manual`），`orders` 两集合合并；内存墓碑在 COMMIT 后同样合并。测试 `log-tombstone-reason`「second delete keeps it manual」。 |
| 2 | CRITICAL | §3.B：**带附件的最终答案在证据检查上被拒** —— 协议 6 的决策不带 `attachments`，`matchesAcceptedReply` 无条件比较，`undefined !== [...]`，于是每个做证据检查的对端都把它当 `bad_assignment` 跳过，回答在那一侧消失 | 只在决策**声明了** `attachments` 时比较（与 `text` 同一规则）。测试 `assignment-evidence`「accepts a protocol-6 decision naming an answer that carries attachments」。 |
| 3 | IMPORTANT | `followupEvents` 不水合：失败的追问会显示空的上一条回答，并持久化进 `meta.followupOutcome` | `followupEvents` 走 `hydrateAll`。 |
| 4 | MINOR | `hydrate` 只按 `(event_id, thread_id)` 查，别的 Order 的回复也能被当成这个 Order 的答案 | 加 `order_id` 条件；`hydrateAll` 同判据。测试 `final-accepted-reference`「same Order's reply」。 |
| 5 | MINOR | `hydrateAll` 是逐行查询，不是「批量」 | 改为每 200 个 id 一条 `IN` 查询。 |
| 6 | MINOR | 测试 harness `logApply` 不模拟手动墓碑（任何 `history` 都放行），基于它的用例会显示内容复活 | `manual` 时取消 history 捷径，与 daemon 的 `historyPassesTombstone` 一致。 |
| 7 | MINOR | 文档：`/api/health` 并没有 `quarantined`（只在 `/api/metrics`）；README 写 schema 7（实际 8）；「搜索索引回复本身」说反了 | 三处已改；`store.ts` 的注释改为 `/api/metrics`。 |

评审同时确认：`events_totals` 无其他读者、聚合与原值等价；schema v8 不留悬挂 trigger/kv；协议 6 断代合理（握手要求严格相等，混合网络无法形成）；写路径无新增工作，唯一读回归是逐行水合（已改为批量）。

## 10. as built 与实测

### 10.1 按批次

- **A**（`7c8ae0a`）：§3.A，schema v7。测试 `log-tombstone-reason`（现 8 条）。
- **B**（`7b06a4f`）：§3.B，协议 6。测试 `final-accepted-reference`（现 4 条）。协议断言更新（`versions`、`protocol-auth`）。
- **C**（`4aa6fc0`）：§3.C，schema v8 + `listByParticipant`。`gate:pages` −6.04%。
- **E**（`5b43eda`、`c268129`）：§3.E，升级前备份、`/api/health.schema`、`cafe daemon status` 的 schema 行、`cafe schema-version`、schema 感知的回滚拒绝、README 手册。测试 `update` 新增「copies cafe.db … refuses a rollback older than the schema」；`versions` 断言 `health.schema`。
- **F**（`89a37c2`）：§3.F，路由内一次 `TeamView`；`isOpenStatus` 收敛 9 处。
- **G**（`20db6ed`）：§3.G，删零引用 `caAgent`；SSE 突刺 96→8 帧；leaf 读取并入 `tls-helpers`；`direct-links` 改用共享 `restartableRoot`。
- **评审修复**（`77bac62`）：§9.1 的 2 CRITICAL + 1 IMPORTANT + 4 MINOR。

### 10.2 实测

- `gate:pages`（120 单，与 main `047ece3` 对照）：193.817 → 182.108 pages/Order（−6.04%），frames 23,258 → 21,853；门槛 +1% 通过。
- `listByParticipant`：计划由 `USE TEMP B-TREE` 改为 `threads_created_id` seek（`query-plans` 新用例钉住）；10k Threads 实测 55.9 ms → 1.8 ms（测绘子代理，暖库）。
- **门禁全套**：typecheck；`npm test` 全量（唯一失败是 CLI 命令树快照缺新命令 `schema-version`，已更新快照）；`routing:eval` 67/67；`npm run check --workspace @cafe/web` + `build:web`；`test:stress` 3 轮 × 32 文件 × 2（分支/基线），分支与基线均 0 失败。
- 未测：多 Host 现场 p99、`perf-p99` 全矩阵、磁盘/内存占用对比、`test:release`（本轮未改打包路径，但改了 schema → 发布前应跑）—— 不做性能倍数声明。

### 10.3 下一轮的入口

见 §4。
