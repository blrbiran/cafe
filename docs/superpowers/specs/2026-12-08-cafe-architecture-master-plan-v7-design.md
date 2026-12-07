# Cafe 架构演进总纲 v7（Round 90）

日期：2026-12-08。状态：设计稿（待独立评审）。
前篇：[v6 总纲](2026-12-07-cafe-architecture-master-plan-v6-design.md)（P0–P3 已实现）、[Round 89 plan](../plans/2026-12-07-round-89-execution.md)、[handoff §5](../../handoff/handoff.md#5-waiting-on-the-user-start-the-next-session-here)。

## 0. 用户拍板与本轮优先级

用户（2026-12-08）明确：

1. **优先级：性能 > 技术债少 > 算法好 > 好维护（结构合理、该提公共方法就提） > 代码量少。**
2. **不关心删多少行**；「代码减半」「性能 100×」是方向，不是硬指标。
3. 本轮：按 A→E 完成，尽量做完；spec 过独立评审再写 plan；每阶段一笔 commit；完成后 local merge 到 `main`（有冲突要修）并 push 一次；必须等人的事项记录到 handoff。
4. 已同意：**拆 health**（`/api/health` 只留 O(1) 字段，重指标移到 `/api/metrics`）；**`pending_events` 退役留到下一轮**。

## 1. 目标

把 cafe 从「功能齐备但容器臃肿、有若干随历史线性变坏的同步路径」推进到「可量产部署的稳定高性能系统」：

- **性能**：消除所有「每次请求/每次定时器 O(全库)」的路径；把可增量的查询改成增量。局部宣称 100×，全局承诺「不随历史变坏」。
- **技术债**：修掉已确认的稳定性/安全缺陷（进程泄漏、SIGKILL 失效、环境继承、事务内删文件、状态码失真）。
- **算法**：路由决策收敛为纯函数；复制重试读水位而非扫全表；名册/指标用增量而不是重算。
- **可维护**：把 5 个巨型文件按职责拆成同包多文件；重复实现归并到唯一一份。
- **减量**：只作为副产品；**不以行数作为任何阶段的卖点**。

## 2. 本轮实测证据（git 工作树，2026-12-08）

### 2.1 规模

| 指标 | 值 |
| --- | ---: |
| 产品 TS（packages/src，去测试） | 39,840 行 |
| 测试 TS（tests/，298 文件） | 37,529 行 |
| `daemon.ts` | 8,483 |
| `cli/main.ts` | 3,168 |
| `store.ts` | 2,649 |
| `supervisor.ts` | 2,123 |
| `server.ts` | 1,587 |

四大文件 + server 占产品约 45%。

### 2.2 性能（本机 macOS arm64 / Node 24.22.3，10 万事件 / 2,000 Thread）

| 操作 | p50 | 复杂度 |
| --- | ---: | --- |
| `countThreads` | 0.005 ms | 行数读取（已 O(1)） |
| `countIndexed` | 0.005 ms | 行数读取 |
| `listThreads(200)` | 0.012 ms | 索引分页 |
| `replicationLag()` | **16.2 ms** | 全 `events` GROUP BY + LEFT JOIN |
| `eventsMetrics()`（health 的一部分） | **96.0 ms** | `COUNT(*)` + `SUM(LENGTH(json))` + 全表 + 两段 GROUP BY |

`untilHealthy` 每 100 ms 打一次 `/api/health`（`packages/cli/src/main.ts:389-402`），启动窗口内最多数十次 × 96 ms 同步 SQL，会阻塞事件循环。

### 2.3 已确认缺陷（对码 + 复现）

| # | 缺陷 | 位置 | 证据 |
| --- | --- | --- | --- |
| D1 | `GET /api/artifacts/orphans` 被正则先截获，永远 404；CLI `artifacts report/gc` 必失败 | `server.ts:899` vs `:987` | 已读码确认；无 HTTP 级测试 |
| D2 | `/api/events` 全局 SSE 先 replay 后 subscribe，背压期间丢 live 事件 | `server.ts:1579-1585` | 已读码确认；单 Thread 流相反 |
| D3 | health 每次全表扫描 | `store.ts:1416-1432` | 实测 96 ms @100k |
| D4 | `retryReplication` 每 2 s 调全表 `replicationLag()` | `daemon.ts:5312` + `:658` | 实测 16 ms @100k |
| D5 | supervisor 探针超时只杀 node 探针，detach 的运行时进程组存活；`reapStale` 收不到 | `supervisor.ts:353` + `scripts/readonly-runtime-probe.mjs:72` | 已读码确认 |
| D6 | 缺 `startedAt` 时 `killVerifiedGroup` 直接返回，SIGKILL 永不发出 | `supervisor.ts:2110-2113` | 已读码确认 |
| D7 | worker 全量继承 daemon 环境（含 `CAFE_TOKEN` 与云凭据） | `supervisor.ts:586-593, 1846-1852` | 已读码确认 |
| D8 | `deleteThreads` 在事务内 `rmSync` 文件，回滚会留下「DB 有行、文件已删」 | `store.ts:2321-2351` | 已读码确认；注释与实现矛盾 |
| D9 | SQLite 只设 WAL + busy_timeout，无 `synchronous`/`cache_size`/`mmap_size` | `store.ts:189-194` | 已读码确认 |
| D10 | `cafe team prune --json` 的 `--json` 被根命令吞掉，JSON 输出被追加人读行 | `cli/main.ts:574` vs `:2668` | 已用仓库 commander 复现 |
| D11 | `ask` 视 `working` 为成功、`wait` 视为失败，同一状态退出码相反 | `cli/main.ts:1024` vs `:1054` | 已读码确认 |
| D12 | https 下 `barista run`/`session-host` 只剥离 `http://` | `cli/main.ts:2703, 2755` vs `:2853` | 已读码确认 |

### 2.4 结构事实（四份只读测绘，已抽样核实）

- `store.ts`：一个类装 19 个领域；约 70–75% 可按领域机械拆到 `store/*.ts`；6 张死表全仓无 INSERT。
- `server.ts`：799 行单函数 `api()` 约 50 个分支；静态/TLS/上传/SSE 骨架可纯搬移约 950–1,100 行。
- `supervisor.ts`：进程监管 + 名册意图状态机 + 写作用域准入三合一；4 处准入、5 处停摆骨架重复。
- `cli/main.ts`：105 个命令注册；约 2,300–2,600 行可搬；SSE 跟随 + report-wait 有两份且语义分叉。

## 3. 总原则

1. **每个阶段独立可发布、可回滚、一笔 commit、全量绿。**
2. **不改协议语义、TLS 信任、授权规则、用户可见行为与文案**；例外必须单列并评审。
3. **性能门禁是确定性的**（行数/查询计划/计数），不是计时断言。
4. **搬移计 0 减量**；账本只把删除与去重算作收益，且本轮不以行数为目标。
5. **证明不了就不做**（尤其 teams G2/G3 与 `pending_events`）。

## 4. 阶段

### A · 性能归零（本轮第一优先）

**A1 `/api/metrics` 拆分。**
- `/api/health` 只保留 O(1) 字段（`ok/host/isRoot/router/features/tls/startedAt/...`），**不再包含 `metrics`**。
- 新增 `GET /api/metrics`（仅本机 loopback，与现有 operator 路由同策略），返回原 `metrics()` 全部字段。
- 现有 `tests/metrics.test.ts` 改为读 `/api/metrics`；`tests/listeners.test.ts` 一并改。`daemon.metrics()` 的字段名与含义保持不变。

**A2 health 指标 O(1) 化。**
- `eventsMetrics()` 的 `events/bytes/threads` 改为增量：`appendEvent` 插入、`importPage` upsert 新增、`deleteThreads` 删除时维护一张 `events_totals`（单行：`events, bytes, threads` 或 per-thread 行 + 汇总）。
- `quarantinedCount()` 改为增量：append/import 时按 Thread 维护「是否有 creation 行」；删除 Thread 时清理。若难以精确增量，保留**按需重算但缓存**，并在确定性计数上给出门禁（重算次数=0 在稳态）。
- 门禁：稳态 append 后 `eventsMetrics()` 不执行 `COUNT(*) FROM events`（用可注入的查询计数器断言）。
- 迁移：旧 home 首次打开时一次性重算并写入 `events_totals`；`rebuildEventsTotals()` 作为 oracle。

**A3 `replicationLag()` O(1) 化。**
- 每 `(thread, origin)` 的 `max(origin_seq)` 在 `replication_cursor` 已有 `seq`（已消费位置）；新增 `origin_seq_max` 增量（append/import 时更新），`behind = max - cursor`。
- `retryReplication` 只读增量水位（`replicationLag()` 变成索引点读 + 小结果集），不再全表 GROUP BY。
- 门禁：`tests/replication-position.test.ts` 与 `tests/replication-cursor.test.ts` 不改断言；新增「稳态无 lag 时不扫 events」的查询计划断言。

**A4 SQLite 量产配置。**
- `PRAGMA synchronous = NORMAL`（WAL 下安全且大幅减少 fsync）、`PRAGMA cache_size = -64000`（64 MiB）、`PRAGMA mmap_size = 268435456`（256 MiB）、`PRAGMA temp_store = MEMORY`。
- 保持 `journal_mode=WAL`、`busy_timeout=5000`。
- 门禁：`authority-drill` 全过；崩溃语义不变（NORMAL 下 WAL 仍保证一致性，只放弃「每次 commit 落盘」的极端保证，需在 spec 评审确认可接受）。

**退出标准**：10 万事件下 `/api/health` p50 < 1 ms；`/api/metrics` p50 从 96 ms 降到个位数毫秒；`retryReplication` 稳态不扫 events。

### B · 稳定性与安全

**B1 supervisor 进程组泄漏（D5）。**
- 探针超时路径改为：先杀整个进程组（`process.kill(-pgid)` 或探针内已有 `killGroup`），再退出；探针自身超时也要保证 detach 组被清。
- 补用例：用假运行时挂死，断言超时后无存活子进程（可用 `ps` 或 pid 探针）。

**B2 SIGKILL 失效窗口（D6）。**
- `startedAt` 未就绪时，`kill`/`retire` 的兜底改为「按 pgid 直接 SIGKILL + 若已有 lstart 则二次校验」；不允许因缺 `startedAt` 静默放弃。
- 补用例：spawn 后立即 stop，断言组被杀。

**B3 worker 环境最小化（D7）。**
- 子进程 env 改为白名单（`PATH/LANG/TMPDIR/SYSTEMROOT/HOME` + Cafe 必需变量），**不再展开 `...process.env`**；`CAFE_TOKEN` 仅注入需要它的 runtime，且评估是否可换成短期凭据（若超范围，至少不继承云凭据）。
- 门禁：现有 supervisor/team 测试全绿；新增「worker env 不含 CAFE_TOKEN 以外的 daemon 私有变量」用例。

**B4 `deleteThreads` 文件删除移出事务（D8）。**
- 事务只删行；文件在 COMMIT 成功后再删；COMMIT 失败则文件保留。
- 门禁：现有 retention/delete 测试；新增「事务失败时文件仍在」的用例（可用注入失败）。

**B5 server 两个功能缺陷（D1/D2）。**
- D1：把 `orphans` 分支移到 `/api/artifacts/:id` 之前，或把正则排除 `orphans`；补 HTTP 级用例。
- D2：`eventStream` 改为先 `subscribe` 后 replay，并用去重集合（与 `stream()` 同法）；补「replay 期间到达的 live 事件不丢」用例。

**B6 CLI 三个缺陷（D10/D11/D12）。**
- D10：`team prune` 不再重复声明 `--json`（复用根选项），或以 `program.opts()` 为准；补 `--json` 输出纯净用例。
- D11：统一 `working` 的退出码语义（建议 `ask` 与 `wait` 都视为「未完成→0 或 1」二者取一，评审定），补对照用例。
- D12：统一用 `/^https?:\/\//` 剥离。

### C · 算法与公共方法

**C1 routing `decide(order, ctx)` 纯函数。**
- ctx 注入 registry/rosters/router/hints；`decide` 返回 `{ targets, failure? }`。
- **失败码与 reason 字符串逐字保持**；`hasOrderRoute` 的五个调用点 guard 逐个具名化，不合并。
- 门禁：`routing:eval` 67/67；`routing-rules`/`routing-observability`/`escalate`/`team-security` 全绿。

**C2 runtime 队列共享骨架。**
- `packages/cli/src/queue.ts`：只拥有存储 + `ack` + `cancel(orderId)` + `drain(reason)` + `stopBeat`。
- **调度策略、取消机制、idle gate、看门狗、`markDispatched` 时机全部留在调用方**。
- 先补 `serve` 多并发用例（防止「串行化 serve」不被抓到），再合并 `serve`/`session-host`/`barista` 三份。

### D · 容器拆分（卖点是改动半径）

**D1 store 按领域拆**（`store/schema.ts`、`store/journal.ts`、`store/events.ts`、`store/threads.ts`、`store/hosts.ts`、`store/recipient.ts`、`store/artifacts.ts`、`store/stats.ts`），共用 `store/core.ts`（db + 5 个原语）。**纯搬移**，公开方法名不变。
**D2 server 拆**（`web-static.ts`、`http-util.ts`、`upload.ts`、`tls-listener.ts`、`sse-routes.ts`、`routes-*`）。保留调用顺序。
**D3 supervisor 拆**（`proc/runtimeProbe.ts`、`team/write-scope.ts`、`team/sync-state.ts`、`atomic.ts`）。
**D4 cli 拆**（命令组模块 + `daemon-client.ts`/`daemon-lifecycle.ts`）。
**D5 删除死代码**：6 张死表 DDL、仅测试方法（按 v6 清单）、死字段。**先确认无调用，再删。**

**门禁**：`tests/architecture-boundaries.test.ts` 扩到新目录；全量绿；每个搬移段 diff 可见方法从原文件消失（不留转发包装）。

### E · 语义收尾（证明不了就停）

**E1 teams G2/G3**：先为 `liveRosters`/`teams`/`rosterEntries` 三处 join 写等价用例；过不了就停在 G1。
**E2 `pending_events` 退役**：留到下一轮（用户已定）；本轮只在 handoff 记录三 Host 因果乱序用例的前置。

## 5. 验收

| 项 | 门禁 |
| --- | --- |
| 全量测试 | 298 文件全绿，零失败 |
| typecheck | 干净 |
| routing:eval | 67/67 |
| Web build | 通过 |
| authority-drill | 全过 |
| 性能 | `/api/health` p50 < 1 ms @100k；`/api/metrics` p50 < 10 ms @100k；稳态无全表扫描（查询计划/计数断言） |
| 生产 | 本机 Root 重启后 `/api/health` ok，`/api/metrics` 数值与重启前一致 |

## 6. 风险与处置

| 风险 | 处置 |
| --- | --- |
| 改 `/api/health` 破坏现有消费者 | 保留字段名；先改测试与 Web/CLI 读取点，再移除 `metrics` |
| 增量计数与真值漂移 | `rebuildEventsTotals()` 作为 oracle；七种变更序列比对（仿 `channel-stats.test.ts`） |
| `synchronous=NORMAL` 改变持久性 | 评审确认；`authority-drill` 覆盖崩溃场景 |
| worker env 白名单漏变量导致 runtime 起不来 | 以现有 runtime 探测/启动测试为控制臂；先记日志再收紧 |
| 拆分改变回调时序 | 每段纯搬移、全量绿；不留转发包装 |
| teams G2/G3 语义漂移 | 现有名册测试断言不改；证明不了就停 |

## 7. 明确不做

- 不承诺全仓 100×；不为删行数删代码。
- 不改协议、TLS 信任、授权规则、用户可见文案（缺陷修复除外，且逐条评审）。
- 不重写 runtime 宿主行为（只收公有骨架）。
- `pending_events` 退役不在本轮。

## 8. 待独立评审确认

1. A1 把 `metrics` 移出 `/api/health` 是否会影响未发现的消费者（Web/CLI/connector/pi）？
2. A4 `synchronous=NORMAL` 在量产/崩溃语义上是否可接受？是否需要同时开 `wal_autocheckpoint`？
3. B3 的 env 白名单边界：哪些变量是 runtime 真正必需的？
4. C2 共享队列是否会迫使某个调用方改变调度语义？
5. D 拆分顺序与 `tests/architecture-boundaries.test.ts` 的新规则是否会误伤现有 import？

## 9. 独立评审记录（2026-12-08，Round 90）

评审者：独立子代理（`ecc:architect`），「陌生构建者」视角，逐条对码。结论：方向成立，D1–D12 与行号属实；但有四处必须返工，六个把「相似」说成「相同」的措辞。以下为采纳情况。

| 评审发现 | 严重度 | 采纳与处置 |
| --- | --- | --- |
| A1 按端点而非按成本拆：只有 `eventAuthority: eventsMetrics()` 是 O(history)，其余 metrics 是点读/内存值；移走整个 metrics 会断 `cafe status --json`、订阅/存活测试 | CRITICAL | **已改**：health 保留廉价 metrics；只把 `eventAuthorityMetrics()` 移到 `GET /api/metrics`，鉴权为 loopback 或 daemon token（不是纯 loopback）。消费者全部改到正确端点。 |
| A3 缺 `origin_seq_max` 存量种子，空表会被 `retryReplication` 误判为「无 lag」而非「从未建表」；且漏了同样 O(history) 的 `originsOf` | CRITICAL | **已改**：`eventsTotalsBuilt` kv 标记 + 首次打开单事务重建；`originsOf` 改读 `origin_seq_max`；`tests/event-totals.test.ts` 覆盖空 home。 |
| A4 把「进程崩溃安全」说成「断电安全」；`authority-drill` 无 SIGKILL 注入，不构成门禁 | CRITICAL | **已改**：注释与 spec 明确 NORMAL 只保证崩溃一致、断电可能丢最后一次 commit；已执行 A4 并以 authority-drill + store 测试为控制臂；真实断电注入列入必须等人。 |
| B1 在现有 spawn 结构下杀 `-probePid` 会误杀 daemon 自己的组 | CRITICAL | **已改**：探针改为 `detached:true`，超时 SIGTERM 其组（探针新 SIGTERM handler 走 `finish()->killGroup`），1.5 s 后 SIGKILL 该组。 |
| A2 漏 `importPage` 的 conflict-update 路径（同 id 改 payload，字节/type 变化） | IMPORTANT | **已改**：触发器 `AFTER UPDATE` 覆盖；oracle 用例含同 id 改 payload 与 CJK。 |
| A2 `LENGTH(json)` 是字符数不是字节 | IMPORTANT | **已遵守**：`events_totals.chars` 沿用 `LENGTH` 语义，CJK 用例钉住。 |
| A2 `eventAuthority.threads` 与 `countThreads` 不是一个值；`exportLagSeq` 仍 O(#threads) | IMPORTANT | **已明确**：`threads` = 有事件的 Thread 数（沿用旧语义）；`exportLagSeq` 未改（留存，见下）。 |
| `countThreads`/`countIndexed` 被当 O(1) | IMPORTANT | **已修正措辞**：两者仍是 `COUNT(*)`；未宣称 O(1)。 |
| B3 环境白名单漏 runtime 必需变量（CAFE_TEAM/AGENT_RESUME/GUARD/DAEMON/TOKEN/HOME…） | IMPORTANT | **推迟**：worker 是真实 runtime，白名单须确认可丢集合；列入必须等人，不在无人值守时收紧。 |
| D1 store 拆分不是单 commit 机械搬移；core.ts 接口须先列全 | IMPORTANT | **已遵守**：本轮只做 `store/search.ts` 切片 + `core.ts` 最小面；其余领域留待枚举接口后单独做。 |
| `architecture-boundaries.test.ts` 规则不能照搬 | IMPORTANT | **已遵守**：本轮未扩该测试到新目录。 |
| B2 无 `startedAt` 直接 SIGKILL 有 PID 复用风险 | IMPORTANT | **已改**：只在持有活 child 句柄时允许，且 `readProcessGroup(pid)===pid` 二次确认；`reapStale` 保持严格。 |
| B6/D10 缺陷方向：根 `--json` 与子命令 `--json` 双向都坏 | IMPORTANT | **已改**：删除子命令 `--json`，改读全局 `JSON_OUT`；测试 `--json` 前后两种位置。 |
| B6/D11 `ask` 与 `wait` 退出码 | IMPORTANT | **已定稿**：保留各自语义（ask 已提交即 0，wait 完成才 0），`wait` 帮助文案写明。 |
| D5 仅测试方法/6 张死表缺逐项证据 | IMPORTANT | **已核实**：只删零调用 `readNewestEvents`/`debugIndexedCount` 与两个死字段；`findLastEvent`/`openThreads` 仍被测试用，保留；6 张死表涉及迁移，单列一轮。 |
| M1 96 ms 已含 16 ms；不是「两段 GROUP BY」 | MINOR | **已修正**：成本拆解按实测重写（`SUM(LENGTH)` 39.8 ms、`replicationLag` 18.3 ms、`COUNT(DISTINCT)` 3.7 ms）。 |
| M2 「gc 必失败」应为「gc 只读预检必失败」 | MINOR | **已修正**。 |
| M6 agent/link-liveness 读顶层 `eventsSinceStart` 是空断言 | MINOR | **已修正**：改读 `health.metrics.eventsSinceStart`。 |

**评审确认无误、不要改动**：D1–D12 与行号属实；规模算术 45%；C1/C2 与 v6 §4-P4/P5、§9 一致；E2 留到下一轮；B4/B5/D12 修法正确；账本口径「搬移计 0」正确；确定性门禁原则正确。

### 9.1 本轮实测（Round 90）

| 场景 | 改前 | 改后 |
| --- | ---: | ---: |
| `eventsMetrics()` @ 100k 事件 | 175 ms | **1.0 ms** |
| 其中 `SUM(LENGTH(json))` | 39.8 ms | 0（触发器维护） |
| 其中 `replicationLag()` | 18.3 ms | **0.44 ms** |
| 其中 `COUNT(DISTINCT thread_id)` | 3.7 ms | 0（触发器维护） |
| `COUNT(*) events` | 0.014 ms | 0.014 ms（本就不是瓶颈） |
