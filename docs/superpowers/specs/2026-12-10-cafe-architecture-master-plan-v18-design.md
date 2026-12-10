# Cafe 架构演进总纲 v18（Round 104）

日期：2026-12-10。前篇：[v17](2026-12-10-cafe-architecture-master-plan-v17-design.md)（协议 6 / schema 8，已合并并推送）。状态：按用户 2026-12-10 的拍板执行（方案 B，度量与热点优先，结构跟着切片走）。

## 0. 用户拍板（2026-12-10，Round 104）

1. **产品形态与拓扑不变**：Root 星型中转（ADR-0001）继续保留。若性能真跟不上再讨论其它方案，本轮不改拓扑。
2. 「代码减半」「性能 100×」是方向性目标，不是硬门槛；不可达不阻塞任何批次。
3. 选 **方案 B**：先补运维度量，再按「低风险性能 → 协议 → 结构 → 测试」的顺序推进；每批独立可发布、可回滚。
4. 每阶段完成提交一笔 commit；本轮全部做完后本地 merge 到 `main`（有冲突则修复），并**一次性授权**推送到 `origin main`。
5. 卡住且必须等人的事项不阻塞：记录到 `handoff.md`，下一轮继续。
6. 有 spec 的批次先派独立 subagent review，再写 plan 并实现。
7. **协议 7 本轮就做**（用户 2026-12-10 追加拍板）：relay 只带引用 + 按 Host 批量的断代不推迟到下一轮。

## 1. 基线（2026-12-10，main @ Round 103，对码与实测）

### 1.1 规模（实测，非文档引用）

| 范围 | 行数 |
| --- | --- |
| `packages/daemon/src`（含 `daemon.ts` 7,823 / 321 方法 / 108 字段） | 26,362 |
| `packages/cli/src` | 8,898 |
| `packages/web/src` | 8,183 |
| `packages/protocol/src` | 3,552 |
| `packages/pi-extension/src` + `packages/connector/src` | 3,590 |
| `tests/` | 356 文件 / 2,081 用例 / 43,954 行 |

### 1.2 四路只读测绘（Round 104，结论）

- **`daemon.ts` 不存在天然分层**：12 个职责簇里 11 个构成一个强连通分量（唯一无入边的是恢复）。切片只能靠注入窄接口（`ViewDeps` / `DeliveryDeps` 的候选签名已测绘）；`metaOf` 有 48 个调用点，是最大耦合点。
- **写路径**（实测，`pages-gate --orders=120 --breakdown`）：182 pages/Order、15.6 pages/event、11.0 pages/COMMIT。模板占比 `INSERT INTO events` 42.2%、`INSERT INTO threads` 20.5%、`search_index` 14.4%、`UPDATE threads` 10.4%、`thread_participants` 6.6%。单事件分两次 `MAX` 查找花 14.5 µs（约占分组提交 CPU 40%）。
- **死代码几乎为零**：475 个导出只有 2 个零生产引用（`apiRouteList`/`apiRouteFor`，路由表测试用）。可减的是重复实现与测试夹具，不是删模块。
- **测试**：157 个文件手写「起两个 daemon」的编排（671 次 `startDaemon`），只有 27 个用共享 `rootChild`；硬 sleep 合计 91.3 s；`scripts/test-support.mjs` 在负载 ≥ 核数时把 in-process worker 压到 2 个。

## 2. 方法

每批改动写清：替代的规则、退场条件、测量方法。门禁沿用（v16 起的规矩）：

- 开发中 `npm run test:changed`；合并前 `npm test` 一次；
- 动存储/复制加 `npm run test:stress` 与 `npm run gate:pages`；
- 发布前 `npm run gate:release`（本轮改了 schema，必须跑）。

确定性门禁优先于墙钟数字：墙钟只做报告（`perf-p99`、`perf-matrix`），跑在同一台机器上对比。

## 3. 设计（按批）

### 3.A 运维度量（无 schema 变更，先做，后面每批都用它证明收益）

新增 `packages/daemon/src/ops-metrics.ts`（纯模块，持有计数器与直方图，不读 Store/网络）：

- **进程**：`process.memoryUsage()` 的 `rss`/`heapUsed`/`external`，`/api/health` 与 `/api/metrics` 各一份；
- **磁盘**：`CAFE_HOME` 所在文件系统 `statfs` 的可用字节与占比；`cafe.db` + `-wal` 文件大小（`stat`，采样缓存 5 s，避免每请求 I/O）；
- **提交延迟直方图**：在 `Store.commitGroup` 与单事务 `commit()` 包一层计时，固定桶（0.25/0.5/1/2/4/8/16/32/64/128/256 ms + ∞），报 p50/p95/p99/max 与计数；
- **积压年龄**：`pending_events` 的行数与最老 `at`（一条索引聚合，仅在 `/api/metrics`）；镜像队列未刷行数；
- **HTTP**：`/api/*` 的请求计数与延迟直方图（同一桶），按「方法 + 路由模板块」聚合，**不含静态资源**；
- **退场条件**：若某项长期为 0 且无人读，删掉它而不是留着装饰。

验收：`tests/metrics.test.ts` 扩用例（直方图分位、磁盘采样缓存、pending 年龄）；`/api/health` 的字段做快照断言。门禁：`npm test`（改的是读路径与计数，不动写事务）。

### 3.B 低风险性能批次（每项单独提交，全部带确定性证据）

1. **删除无人读的索引 `threads_closed_activity`**（schema v9 迁移步骤：`DROP INDEX`）。它的唯一消费者（已删除的拉取路径 `recentThreads`）在 Round 102 已随文件删除，全仓 grep 零查询。预期 −1.2% pages/Order（Round 99 录制中 −1.9%）。验收：`query-plans` + `gate:pages`。
2. **`history()` 走索引**：现在按类型翻 200 行一页、逐行 `JSON.parse`，在 5,000 条回复的 Thread 上实测 **30.9 ms**，而每次追问都要付。改为两条索引查询（`events_final_answer` 部分索引取最终答案、`events_order_type_seq` 取创建/替换），按 `seq` 合并取最近 12 条。验收：差分测试（新旧实现对 200 个随机 Thread 结果逐字相等）+ 计时探针；`gate:pages` 不变。
3. **Store 每 Thread 序号计数器**：`appendEvent` 的两次 `MAX` 查找改为首次读取后缓存、插入时自增；`importPage`、`deleteThreads`、回滚与事务失败路径必须失效缓存。预期 −14.5 µs/事件（分组提交 CPU 约 −40%）。风险：写者租约已保证 daemon 是唯一追加者；验收：`statement census`、复制/导入测试、`perf-p99 --profile` 前后对比。
4. **Web 长对话缓冲有界**：`detail.events` 现在无限追加且每批重建 `Set`（O(history)/事件）。改为上限 2,000 条 + 增量 id 集合。验收：`web-*` 渲染测试 + 单测。
5. **micro**：`eventColumns` 每次调用重建 `Set` 改为模块级；删除零引用的 `findLastEvent`；`isOpenStatus` 在 web/cli/pi 的 6 份手写谓词统一走 `@cafe/protocol`。
6. **HTTP 视图类型进 protocol**：`Snapshot`/`ThreadDetail`/`ChannelInfo`/`TeamView`/`RuntimeConfig` 目前是 web 手抄 daemon 的返回形状，可无声漂移。改为 protocol 的 schema（zod）+ `z.infer` 类型，daemon 与 web 共用。验收：`typecheck` + 快照测试。

不做的：提交合并放大（Round 95 已实测更慢）、Thread 行拆分（+2.9%）、索引裁剪（−4.6% < 5%）、读 worker（读占 2%）、`synchronous=FULL`（−14%）。

### 3.C FTS contentless（schema v10，写页 −4~7%）

`search_index` 现在是普通 FTS5 表，重复存一份正文（14.4% 写页）。改为 contentless FTS5（`content=''`, `contentless_delete=1`），行号即主键，结果元数据（`event_id/thread_id/order_id/who/at`）放侧表 `search_meta(rowid INTEGER PRIMARY KEY, …)`：

- 写入：先拿 rowid（自增计数存 kv），插侧表，再插 FTS（只索引 `text`）；
- 查询：FTS 返回 rowid → 侧表 join 取元数据 → 按 `at` 排序（侧表索引）；
- 删除：`DELETE FROM search_index WHERE rowid = ?`（`contentless_delete=1`）；Thread 级删除按侧表条件先取 rowid；
- 迁移：v9→v10 重建（drop + recreate + 从 `events` 回填，回填走既有 `backfillSearchIndex` 路径，分批事务）；
- 退场条件：若 FTS5 版本不支持 `contentless_delete`（SQLite < 3.43），本批整体回退，记录在 handoff。

实测（探针）：随机 1.2 KB 中文 3.26 → 2.26 frames/event；重复 3 KB 1.29 → 0.29。验收：`search-index`/`retention`/`search-catchup` 全绿 + `gate:pages` + 10k 事件 home 上 `cafe search` 计时。

### 3.D 结构批次（技术债：同一规则一处权威）

1. **查询/视图切片**：把 `withClarificationState`/`threadView`/`snapshot`/`thread`/`orderResult`/`projectTaskMetas` 等（V 簇，369 行）抽到 `packages/daemon/src/views/`，依赖注入 `ViewDeps`（测绘给出的签名）。`daemon.ts` 保留同名薄方法，调用点不变。这一步同时消掉路由里剩余的 TeamView 重建（v17 §3.F 的后续）。
2. **Root/子 RPC handler 合并**：`onChildDaemon` 与 `bindUplinkHandlers` 里 5 对近重复（teamUpsert/teamRemove/channelDigest/teamRoster/hostIdentity）收敛为主要求 + 两侧各自的授权差异。
3. **relay 授权判定**：`bindLink`/`onChildDaemon`/`bindUplinkHandlers` 三份收敛为一个 `relayAccept` 工厂。
4. **有界 Root RPC + 本地兜底**：4 份 try/request/catch 收敛为一个 `rootOrLocal()`。
5. **server.ts 路由校验**：在 `handleRequest` 已集中鉴权的基础上，加 `route({schema, handler})` 包装，去掉 ~150–250 行手写校验；SSE/流式路由显式豁免。风险中高，放最后，失败可单独回退。

每项验收：`architecture-boundaries` 扩展（新目录只允许窄依赖）、全量测试、`api-routes` 快照。

### 3.E 测试批次（可维护与墙钟）

1. **负载高时 worker 被压到 2 个的缺陷**：`scripts/test-support.mjs` 的 `idle = cores − load; fit = max(2, idle/2)` 改为有下限的按核数比例（例如 `max(4, ceil(cores/2))`，并保留 `CAFE_TEST_WORKERS` 覆盖）。这是机器负载相关的老问题，不是测试本身。
2. **拆 `pi-extension.test.ts`**（2,120 行 / 100 用例 / 11.9 s 硬 sleep）：按主题拆 4 个文件，sleep 换 `waitFor`/事件。
3. **缩小硬 sleep**：`unicast-deadline` 15.5 s → 目标 ≤4 s（1 s 脚本延迟 + `SHORT` 截止）；`collect-all`/`routing-grace`/`reply-entry`/`followup-recovery`/`client-reconnect` 各缩到必要下限。
4. **合并重复夹具**：4 个 roster 单面文件并入 `team-roster.test.ts`；12 个 daemon 级单用例文件并入邻居；`useCleanup`/`tempDir` 统一（约 −150~200 行）。
5. **纯函数层**：`event-totals.test.ts` 更名 `events-metrics.test.ts`；删「旧别名保留一版」的断言（`eventsSinceStart`、`replicationLag` 缺失）。

不做：把 157 个双进程编排一次全迁 `rootChild`（风险大于收益，按文件逐步迁）。

### 3.F 协议 7：relay 只带引用 + 按 Host 批量（仅当 B–E 全部门禁通过才落地）

- 线上 `order/relay` 从「每目标一份 order + creation + assignmentEvent 全文」改为「每 Host 一帧，`{orderId, threadId, targets: [{agentId, assignmentId, targetHostId}]}`」；
- 收端按 `(threadId, eventId)` 从本地已提交的日志行解析出 creation/assignment 证明并校验；若证明尚未到达（直连上创建事件可能晚于 relay），把该目标暂存进 `pending_events` 的等待表，创建事件到达后重放（与 ADR-0009 同机制，不新增表）；
- 退场条件：若直连的「证明未到」比例在压测中 > 0 且重放不能收敛，回退到「引用 + 按需回填请求」；
- 验收：广播 8 目标时字节数与帧数前后对比、`routing:eval` 67/67、`test:stress` 3 轮、`gate:pages` 不升。

**风险声明**：这是本轮唯一需要全网络断代的批次（协议 7，所有 Host 与 TUI/Web 一起升级）。若在实现中发现语义风险高于收益，本批不合并，只在 spec 中保留设计与测量，handoff 记录为下一轮入口。

## 4. 不做的

- Root 星型中转改造（用户本轮拍板保留）；
- 换存储内核（append-only 文件 + 索引）：与「可量产稳定可靠」冲突；
- 一次性把 `daemon.ts` 拆成 12 个模块（强连通分量，只能注入依赖，且不减行）；
- 已否决项：提交合并放大、Thread 行拆分、索引裁剪、participants 改键、L11 读 worker、全局 100× 验收线。

## 5. 独立评审

（见 §5.1，评审后回填。）

### 5.1 处置

（待评审。）

## 6. as built 与实测

（实现后回填：每批的提交、门禁结果、实测数字。）
