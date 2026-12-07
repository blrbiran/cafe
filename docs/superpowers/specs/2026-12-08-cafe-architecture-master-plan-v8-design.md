# Cafe 架构演进总纲 v8（Round 91）

日期：2026-12-08。状态：设计稿（待独立评审）。
前篇：[v7 总纲](2026-12-08-cafe-architecture-master-plan-v7-design.md)（A→D 第一批已实现）、[Round 90 plan](../plans/2026-12-08-round-90-execution.md)、[handoff §5](../../handoff/handoff.md#5-waiting-on-the-user-start-the-next-session-here)。

## 0. 用户拍板与本轮优先级

用户（2026-12-08，第二轮）：

1. **优先级：性能 > 技术债少 > 算法好 > 好维护（结构合理、该提公共方法就提） > 代码量少。**
2. **不要只考虑怎么做简单**；目标是整体最优、技术债最小、尽量不需要人干预。
3. 「代码减半」「性能 100×」是方向，不是硬指标；不关心删多少行。
4. 本轮：遇到必须等人的事就跳过，继续做不必等人的部分；做完 local merge 到 `main` 并 push 一次。
5. spec 过独立 subagent 评审 → 写 plan → 实现；每阶段一笔 commit；全量绿再提交。

## 1. 诊断：v7 之后还剩什么（本轮实测，2026-12-08）

### 1.1 规模（现测）

| 指标 | 值 |
| --- | ---: |
| 产品 TS（packages/*/src，去测试） | 44,626 行 |
| `daemon.ts`（单类 339 个方法） | 8,471 |
| `cli/main.ts`（92 个命令） | 3,173 |
| `store.ts`（145 个方法、33 张表） | 2,662 |
| `supervisor.ts` | 2,153 |
| `server.ts`（`api()` 一个函数 69 个分支） | 1,604 |
| 测试 | 299 文件 / 37,736 行 / 1,851 通过 |
| 全量测试墙钟 | 248.6 s |

`daemon.ts` + `cli/main.ts` + `store.ts` + `supervisor.ts` + `server.ts` = 18,063 行，占产品 40%。

### 1.2 写路径：一次元数据写 4.44 ms，其中 3.4 ms 是白花的

`putThread` 在每次元数据刷新时执行（`order.created/replaced/closed` 立即，其余 150 ms 合并）。2,000 Thread 实测分解：

| 步骤 | 耗时 | 说明 |
| --- | ---: | --- |
| `JSON.stringify(meta)` | 0.034 ms | 必要 |
| `SELECT channel,status` 读旧行 | 0.005 ms | 索引点读，必要 |
| upsert `threads` 行 | 0.100 ms | 必要 |
| **`refreshChannelTimes()`** | **1.698 ms** | 每个事件重扫全频道 |
| **`writeParticipants()`** | **1.725 ms** | 每个事件 DELETE 全行 + 52 条 INSERT |

两处合计 **3.42 ms / 4.44 ms = 77%** 的写成本花在「本来增量就能维护」的派生数据上。

- `refreshChannelTimes()` 的 `MAX(COALESCE(last_activity, created_at))` 使 `threads_channel_activity` 不可用；隔离库里 1,333 行/频道 = 0.215 ms，纯索引 MAX = 0.0035 ms（**61×**）。真实库里两者都 ~1.6 ms（页缓存压力），所以正解不是「换索引」，而是**根本不扫**：写时盖章（实测 0.006 ms），只在删除/换频道时重算一次。
- `writeParticipants()` 每次都 DELETE + 52 条 INSERT。改成「集合没变就不写 + `json_each` 差量」实测 **0.17 ms**（**10×**）。

### 1.3 复制重试：每 2 s 一次，6.6 ms 全是可避免的

| 步骤 | 实测 | 问题 |
| --- | ---: | --- |
| `recentThreadsForReplication(500)` | 0.71 ms | `ORDER BY (status IN (...))` 是表达式 → `SCAN threads` + `USE TEMP B-TREE FOR ORDER BY` |
| 500 × `originsOf()` | 5.87 ms | 逐 Thread 点查 |
| 合并为 1 条 `IN (...)` 批量查询 | **0.53 ms** | **11×** |
| 存成 `terminal` 列 + 索引后排序 | **0.145 ms** | **5×** |

每 2 s tick：**6.6 ms → ~0.7 ms**，且不再随 Thread 数增长（排序走索引 scan-with-limit）。

### 1.4 「读一整条 Order 只为回答一个问题」

`fullLatestReply()` 被摘要 digest（每 60 s × 每频道最多 20 条）、`channelThreads(full=1)`、`noteChildClosed` 调用，实现是 `readOrderEvents()` 解码整条 Order。实测 500 事件 Order：

| 做法 | 耗时 |
| --- | ---: |
| `readOrderEvents()` 全解码 | 0.666 ms |
| `facts.finalReply()`（`final_answer` 已建列，走索引） | **0.030 ms（22×）** |

`final_answer = 1` 目前无索引（走 `events_order_seq` 扫该 Order）：加 `(thread_id, order_id, final_answer, seq DESC) WHERE final_answer = 1` 部分索引后 0.083 → **0.009 ms（9×）**，同时让 digest 的 20 条走点读。

### 1.5 传输：`/api/snapshot` 90 KB 明文 JSON，可压到 17.8 KB

`send()` 对**所有** JSON 路由只做 `JSON.stringify`，无压缩；静态资源才预压。本机实测：

| 载荷 | 原始 | gzip | 比 |
| --- | ---: | ---: | ---: |
| 生产 `/api/snapshot`（14 Thread / 77 事件） | 90,834 B | 17,804 B | **5.1×** |
| 200 Thread 摘要（CJK 正文，压缩测试） | 567 KB | 3.9 KB | 143× |
| gzip CPU（567 KB） | — | 1.23 ms | 一次 |

Web 端每次 initialize/重连都拉全量 snapshot；无压缩等于把 5 倍的字节摊在 WebSocket 之外的每一次加载上。

**注意**：`packages/cli/src/daemon-http.ts:pinnedRootRequest` 用 `http.request` 手工构造 `Response`，undici **不会**为手工构造的 Response 解压。启用压缩必须在该传输里 gunzip 并去掉 `content-encoding`，否则远程 CLI 的全部 JSON 会解析失败。

### 1.6 结构：同一件事仍然有 2–4 份实现

| 主题 | 现有实现 | 后果 |
| --- | --- | --- |
| 事件 → Thread 视图 | `updateMeta()`（live）、`recover()` 内联、`repairInterruptedCancellations()` 内联、`replayAssignmentEvents()` | 4 处，任何规则改动要改 4 次 |
| 列表视图组装 | `summaryMeta` / `withClarificationState` / `mirrorOf` / `projectTaskMetas` 在 8 个路由里以不同组合调用 | 裁剪与派生状态按端点漂移（#123、#292、#244 都是这么来的） |
| 每 Thread 的子 Thread 查询 | `snapshot` 对 200 条各查一次 `listThreadsByParent`，最多 10k 行 | N+1，且单次无上限 |
| 跨 Host 复制 | 逐事件 push + `threadBackfill` + witness + `pending_events` | 4 套并行机制（v7 已定：`pending_events` 退役留后） |
| 客户端等待/跟随 | CLI `follow.ts`、MCP `waitOrder`、pi-extension、connector 各写一遍 | 同一个「等到关闭」语义 4 份 |
| 布局 SQL 分散 | `store.ts` 一文件 33 张表；领域边界只切了 `search.ts` | 无边界可强制 |

### 1.7 测试资产：37.7k 行，其中大量是重复的脚手架

- `helpers.ts` 的 `startDaemon` 被 169/299 文件复用，但 **25 个文件各自实现 `mkdtemp` 脚手架**，`mkdtempSync` 全仓 226 处。
- root+child 双进程套路复制 **117 个文件**；`restartableRoot` 有 2 份近似实现；CLI 子进程包装约 10 份；HTTP stub 约 20 种形状；TLS 注册流程 2 份。
- 明确的重复场景：`e2e.test.ts` 的 3 条路由断言重测 `routing-rules.test.ts`；`web-task-status.test.ts` 的 `projectThreadTaskStatus` 块被 `result-exit.test.ts` 覆盖；`store-order-markers.test.ts` 与 `order-facts.test.ts` 重测同一组标记语义；`sse-envelopes.test.ts` 与 `sse-framing.test.ts` 重测解码器。
- 13 个 `web-*.test.ts` 用 `readFileSync` 读 `.tsx` 源码断言子串——它们保护的是文本不是行为。
- 全量 248 s 里，`pi-extension.test.ts`（2,095 行、144 个 `waitFor`）是最大的单点成本。

## 2. 目标架构：五层 + 三条「唯一一份」

```
domain/     纯函数：OrderState 折叠、Thread 投影、路由决策、结果生成     （不 import store/daemon）
store/      SQLite 权威：一个领域一个文件，共用 core.ts                 （不 import daemon）
daemon/     编排：生命周期、复制、定时器、权限                         （不 import server/cli）
api/        HTTP/peer 适配：路由表 + 鉴权策略 + SSE                    （不 import cli）
runtime/    supervisor / cli / web / connector                         （只经 api 或 daemon 接口）
```

依赖只能向下。`tests/architecture-boundaries.test.ts` 从只检查 `domain/` 扩到检查五层的 import 方向。

**三条唯一一份规则：**

1. **事件 → Thread 视图只有一份。** `domain/thread-state.ts` 的 `applyThreadState` 是唯一折叠；`daemon.ts` 的 `replay(events)` 是唯一「把一段事件喂进折叠」的入口；live、recover、repair、pending 重放都调它。
2. **出站视图只有一份。** 新增 `views/thread-view.ts`（服务端），签名 `threadView(meta, ctx): ThreadMeta`，`ctx` 注入 clarification/mirror/clip/participants 所需事实。列表、详情、snapshot、SSE 推送、digest 全部调它，**协议字段与裁剪规则不再按端点分叉**。
3. **派生数据只在写路径增量维护。** 任何「能由事件/行推导出来的数」都不允许在读路径重算：`channel_stats` 时间列、`events_totals`、`origin_seq_max`、`export_lag`、`thread_participants`、`threads.terminal`。读路径只允许点查与索引范围查。

**派生数据的两条纪律：**

- **盖章（stamp）优先于重算**，但只对「单调不减」的列（活动时间、已导出序号）。删除与回退单独重算，且只重算受影响的分区。
- **每个派生表必须有一个 oracle**（全表重算函数）与一个等价用例（七种变更序列），并且有 `rebuild*()` 供运维与测试。

## 3. 阶段

每阶段独立可发布、可回滚、一笔 commit、全量绿。门禁是**确定性断言**（查询计划、字节数、计数等价），不是计时断言。

### A · 传输与写/读热点（性能兑现，最高优先）

| 段 | 内容 | 门禁 |
| --- | --- | --- |
| A1 | `send()` 按 `accept-encoding` 对 **> 1 KB** 的 JSON 做 gzip；`daemon-http.ts` 的 pinned 传输解压并去掉 `content-encoding` | `/api/snapshot` 响应头 `content-encoding: gzip` 且字节数 < 原始 1/2；远程 CLI 全量测试绿 |
| A2 | 频道活动时间改为**写时盖章**（`MAX(last_activity, 新值)`），删除与换频道时 `refreshChannelTimes()` 重算 | `channel-stats.test.ts` 七种序列与 oracle 相等；`putThread` 不再调用该查询（查询计数器断言） |
| A3 | `writeParticipants` 先比对当前集合，只有变化才写；差量用 `json_each` 一条 SQL | 参与者索引与 `threadParticipantsFromEvents` oracle 相等；稳态写路径 0 次写 |
| A4 | `threads` 增加 `terminal` 列（`status IN (done,failed,cancelled)`）+ `(terminal, last_activity DESC)` 索引；`recentThreadsForReplication` 走索引 | `EXPLAIN QUERY PLAN` 不含 `USE TEMP B-TREE`；返回集合与旧表达式逐项相等 |
| A5 | `originsOf` 批量版一次查多个 Thread；`askAhead` 用它 | 与逐条结果等价；500 Thread 只发 1 条 SQL |
| A6 | `fullLatestReply` 改用 `facts.finalReply`（索引点读），仅在事实缺失时回退整条读 | digest / `full=1` 文案与事件时间不变；`readOrderEvents` 调用计数下降 |
| A7 | 新增 `events(thread_id, order_id, final_answer, seq DESC) WHERE final_answer = 1` 部分索引 | 查询计划用该索引；`finalReply` 语义用例不变 |
| A8 | `exportLagSeq` 改为写时维护的计数（导出前进、删除回退），`eventsMetrics` 不再逐 `journal_export` 行子查询 | 与旧全表答案逐场景相等；`/api/metrics` 无 `journal_export` 子查询 |

### B · 读路径统一（正确性 + 结构）

| 段 | 内容 | 门禁 |
| --- | --- | --- |
| B1 | 新增 `views/thread-view.ts`：唯一出站组装（裁剪、clarification 派生状态、mirror、参与者）。8 个路由改调它 | 每个端点返回的 `ThreadMeta` 与改前逐字段相等（快照对比用例）；文案不变 |
| B2 | `projectTaskMetas` 的子 Thread 查询改为一次 `IN (…)` 分组查询，单条 Thread 的子数量设上限并显式报告 partial | 200 Thread snapshot 只发 1 条子查询；`taskStatus`/`pendingChildren`/`delegatedChildren` 与旧值相等 |
| B3 | `search` 的短查询回退改为走 `events` 表的索引范围 + `LIMIT`，不再全量解码所有 JSONL | 短查询命中集合不变；`stats.scanned` 有上界 |

### C · store 领域拆分收尾

`store/core.ts` 收齐所有领域共用的原语：`SqliteDb`、`threadMeta`、`requireThreadId`、语句缓存、`tx(fn)`。

领域文件：`events.ts`、`threads.ts`、`journal.ts`、`hosts.ts`、`artifacts.ts`、`recipients.ts`、`stats.ts`、`replication.ts`。

**做法**：领域对象自己拥有 SQL 与语句缓存；`Store` 变成组合根，`store.events.readOrderEvents(...)`。调用点分领域迁移；迁移完的域，`Store` 上的同名转发删除。**不允许**为了少改调用点而永久保留第二份实现。

门禁：每段 diff 里 SQL 文本只出现在领域文件；`architecture-boundaries` 阻止 `daemon.ts` 直接拼 SQL；全量绿。

### D · server 拆文件 + 声明式路由表

- 路由表：`routes.ts` 导出 `{ method, pattern, auth, handler }[]`；`api()` 变成「匹配 → 鉴权 → 调 handler」的 40 行调度器。
- 鉴权策略集中成 5 个具名策略（`public`/`loopback`/`token`/`agent`/`operator`），每个现有分支映射到一个策略并逐条对齐。
- 静态、TLS、上传、SSE 各自成文件。

门禁：路由清单与改前逐条对齐（表驱动用例断言 method+path 集合不变）；鉴权用例全绿。

### E · supervisor / cli 拆分

- supervisor：`proc/`（spawn/guard/probe/log）、`team/write-scope.ts`、`atomic.ts`。
- cli：命令组模块 + `daemon-client.ts` / `daemon-lifecycle.ts`。
- **B3 worker env 白名单继续等人**（见 §6）；本轮只把 env 构造收成一处函数，为白名单留好接缝。

### F · 测试资产收敛

| 段 | 内容 |
| --- | --- |
| F1 | `tests/harness/`：`tmpHome()`、`rootChild()`、`restartableRoot()`、`runCafe()`、`stubDaemon()`、`fakeAppServer()`、`TLS_MODE`。25 份 mkdtemp、117 处 root+child、10 份 CLI 包装、20 种 stub 收敛到各一份 |
| F2 | 删除被完全覆盖的重复场景（§1.7 清单），保留每一层至少一条 |
| F3 | 13 个源码子串测试：能改写成行为断言的改写，纯结构守卫的合并成 1 个文件 |

门禁：全量绿；文件数下降；墙钟不回升。

## 4. 验收

| 项 | 门禁 |
| --- | --- |
| 全量测试 | 全绿，零失败，零 unhandled error（含本轮修的 shutdown 竞态） |
| typecheck | 干净 |
| routing:eval | 67/67 |
| authority-drill | 全过 |
| Web build | 通过 |
| 写路径 | `putThread` 在 2,000 Thread 下 < 1 ms（改前 4.44 ms） |
| 复制 tick | `flushBackfill` 预算 < 1 ms（改前 6.6 ms） |
| 传输 | `/api/snapshot` gzip 后字节数 < 原始 1/2 |
| 结构 | 五层 import 方向门禁；`api()` < 100 行；每段拆分后原文件方法消失 |
| 生产 | 本机 Root 重启后 `/api/health` ok，`/api/metrics` 与重启前一致 |

## 5. 风险与处置

| 风险 | 处置 |
| --- | --- |
| gzip 破坏手工构造的 Response（pinned 传输） | A1 同笔改 `daemon-http.ts` 解压，并加远程 CLI 用例 |
| 盖章的频道时间与全表答案漂移 | 保留 `channelStatsFromTable()` 作 oracle；删除/换频道重算；七序列等价用例 |
| 参与者差量漏写 | 每次写后与 `threadParticipantsFromEvents` 比对（测试内）；稳态断言 0 次写 |
| `terminal` 列与 `status` 不一致 | 列由触发器/同一语句维护；oracle 用例；旧库首次打开回填 |
| 视图统一改变某端点字段 | B1 用「改前快照 vs 改后快照」逐字段比对 |
| 领域拆分改出 SQL 语义差异 | 纯搬移 + 全量绿；SQL 文本原样搬运，不重写 |
| 测试收敛删掉真覆盖 | 只删被明确覆盖的；每层保留一条；CI 绿 |

## 6. 明确不做 / 必须等人

- **不做**全仓重写；不改协议、TLS 信任、授权规则、用户可见文案。
- **不做** `pending_events` 退役（需要三 Host 因果乱序用例）。
- **等人**：B3 worker env 白名单（真实 runtime 依赖哪些变量）。
- **等人**：A4 `synchronous=NORMAL` 的断电语义（v7 已应用，用户 2026-12-08 已说可接受 → 本项结案，只记录）。
- Teams G2/G3 继续停在 G1。

## 7. 与「减半 / 100×」的关系

诚实口径：

- **性能**：A 段兑现的是「热点不再随历史增长」+ 单点 5–60×（频道时间、参与者、复制 tick、摘要解码、传输字节）。不存在全仓 100×；本轮不宣称。
- **减量**：真实减量来自（1）删除被覆盖的重复测试，（2）删除死代码与重复骨架。**容器拆分（C/D/E）不计减量**。2,000 行级的一步到位不现实，本轮给的是「边界可被机器检查」。
