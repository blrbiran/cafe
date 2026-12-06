# Cafe 架构演进总纲 v3（Round 83）

日期：2026-12-06。状态：待独立评审。
前篇：[v2](../specs/2026-12-06-cafe-architecture-master-plan-design.md)、[路线图](../../specs/2026-12-04-cafe-architecture-roadmap.md)。

## 0. 这份文档要解决什么

v2 运行了 6 轮（Round 77–82）。实测账本：

| 指标 | v2 起点（R80） | Round 82 末（本文件实测） | Δ |
| --- | ---: | ---: | ---: |
| 产品 TS/TSX | 41,570 | **42,384** | +814 |
| 测试行 / 文件 | 34,856 / 276 | **36,488 / 291** | +1,632 / +15 |
| `daemon.ts` | 9,218 | **9,002** | −216 |
| `daemon.ts` 方法数 | 354 | **347** | −7 |
| `Store` | 1,758 | **1,928** | +170 |

六轮做出来的东西都是**真的**（journal 索引、SSE 有界写、领域结果投影），但它们都建立在同一个未动的地基上：

> **事件日志同时充当查询库。** 全仓有 **53 处**直接读 journal 的调用点（`daemon.ts` 51、`server.ts` 1、`followup-outcome.ts` 1）；其中 `daemon.ts` 的分布是 `findLastEvent` 18、`readOrderEvents` 13、`readEvents` 5、`findEventById` 5、其余 10。`Store.appendEvent`（`store.ts:719`）每写一条带 assignment 的事件，都先调 `getOrderAssignment`（`store.ts:655`）**整文件读出并解析整个 Thread**。索引只是让它变便宜，没让它消失。索引本身还有 338 行代码 + 172 行测试要维护，且它只在 8 MiB 以内、缓存未失效时有效。

v2 的结论因此必须修正：**在"日志即查询库"不变的前提下，代码不会净减，性能上限就是"有界扫描"。** 把 `daemon.ts` 切成 6 个 1,500 行的文件（#325）仍是搬移，不产生净减，且存储换轨后还得把刚分好的边界再改一遍。

v3 的路线由用户 2026-12-06 拍板：**路线 B —— 存储换轨优先**。授权："在合适的时机切换"。

---

## 1. 为什么 B 能同时兑现三个目标

三个目标不是三件事，是同一件事的三个投影。证据在代码里。

**本轮新测的悬崖（Node 24.22.3 / macOS arm64，9 个热样本，`scripts/perf-query-recovery.ts`）：**

| Thread 事件数 | journal 字节 | assignment 点查（索引生效） | 索引是否生效 |
| ---: | ---: | ---: | --- |
| 100 | 20 KB | 0.064 ms | 是 |
| 10,000 | 2.08 MB | 0.067 ms | 是（≤ 8 MiB） |
| 100,000 | 21.0 MB | **103.2 ms**（扫描回退） | **否 — 超过 8 MiB 上限** |

也就是说：journal 索引在 Thread 超过约 8 MiB 后**整块失效**，精确点查退回 O(文件)。这不是理论风险，是当前代码在同一台机器上可复现的行为。SQLite 索引点查的成本阶是 O(log n)，与文件大小无关——这是 B 的核心论据。

**（a）性能。** 现在每个"精确事实"查询的复杂度是 O(文件字节)。改成一个索引点查是 O(log n)。这不是把工作做快，是把工作的**阶**改掉——这才是 "100×" 唯一站得住的口径（v2 §6.4 自己也是这么说的）。上表 103 ms → 亚毫秒就是这一档。

**（b）删代码。** 以下代码在投影表就位后**整块失去存在理由**：

| 整块可删/可退役 | 位置 | 行数 |
| --- | --- | ---: |
| journal 派生索引（**本轮不删**：§5 R4 依赖其计数器，且签名判据尚未被投影取代） | `journal-index.ts` + 测试 | 0（保留） |
| 反向扫描 / 整文件读 / 分页扫描 | `store.ts` `readEvents`/`scanBackward`/`readEventsPage`/`readEventsSince`/`readEventsTail` | ~180 |
| `daemon.ts` 中 18 处 `findLastEvent`（改为具名查询） | `daemon.ts` | ~200–350（其余 35 处读不在此接口） |
| K1b JSONL 提交见证 | `journal-witness.ts`、`confirmAssignmentAppend`、`pending_events` | 232 + ~90 |
| 旧写入路径 / `noLock` / 测试专用 `commitPendingEvents` | `store.ts` | ~80 |
| 修正旧数据的启动扫描（`finalReplyAt`/`finalReport` backfill） | `daemon.ts` + 3 个测试 | ~250 + ~500 |
| 旧存储格式测试（K1b、JSONL 读写块） | `tests/k1b-*.test.ts`、`store.test.ts` 部分 | ~1,400 |
| **小计（评审后重估）** | | **产品 ~1,200–1,400 / 测试 ~1,700**；本轮 S1–S5 只触及其中约 300 行产品，其余要等 S6–S9 |

**（c）技术债与 C/D 门禁（独立评审后已收窄）。** 初稿说"事务会把 C/D 塌缩成两行表"，评审证明这是过度声明。准确边界：

| 门禁 | 事务能替代吗 |
| --- | --- |
| B：见证帧三态、断尾/EOF、`confirmAssignmentAppend` | **能。** 一次提交就不存在"写了但没行"的中间态。 |
| D：reserved / committed / unresolved，以及"不可创建的查询" | **能。** 同一事务写幂等键行。 |
| C：入队在 journal 之后的**顺序** | **能。**（同一事务内） |
| C：发送 → socket → 接收方应用，跨两进程/Host | **不能。** 丢 ACK、同 ID 重投、收件方 `applied/deferred`、重启重驱、能力协商、runtime 恰好执行一次，都是代码与外部进程事实。 |
| 跨传输的 principal 身份（agentId 会变） | **不能。** |

而且 P0/P1 期间**不存在横跨 JSONL 与 SQLite 的事务**（§2.1 的顺序是 append 再 upsert）。所以 S8 在本轮只能证明"SQLite 内的顺序与幂等"，不能声称 C/D 已过门；真正的合并要等 P2 切换之后。这条纠正直接决定 S8 的验收措辞。

**（d）无人值守。** 现在"事件写了但 meta 没写"是一个真实的中间态，靠启动 backfill 修。事务让这个中间态不存在，删掉的是整整一类"需要人/需要重启修"的故障。

---

## 2. 决定性设计问题：权威边界

Route A / JSONL 权威 / ADR-0003 是现行已拍板决策。v3 **不推翻**，分三步走：

| 阶段 | 事件权威 | 投影表角色 |
| --- | --- | --- |
| **P0（本轮）** | JSONL（不变） | **派生**。同一 `appendEvent` 调用内、追加成功后同步 upsert；可丢弃可重建；任一不一致回退扫描 |
| **P1（本轮）** | JSONL（不变） | 查询主路径。启动时用**有界游标**补齐投影，不再整库重扫 |
| **P2（本 session 只做隔离演练）** | SQLite（切换） | 权威。JSONL 降为异步审计导出 |

关键约束（必须写进每条切片）：**P0/P1 期间，投影不是授权证据。** 授权仍读 journal 原文（v2 §3.2 已定）。投影只回答"定位到哪里"，答案永远要对原文复验。

### 2.1 P0 的同步性：单写者假设的边界与失效判据

**初稿说"全仓只有一个 journal 写入口"，独立评审证明这是错的。** 实际写会话文件的地方：

| 写者 | 位置 | 当前状态 |
| --- | --- | --- |
| `Store.appendEvent` | `store.ts:743`（`appendFileSync`） | 生产唯一路径 |
| `Store.commitPendingEvents` | `store.ts:953` → 调 `appendEvent` | 同一条路径 |
| `journal-witness.appendWitnessedFrame` | `journal-witness.ts:193/208/203`（`O_APPEND` + `writeFile` + `link`） | 目前只在测试与 `tests/fixtures/k1b-*` 使用；**C/D 规格计划用它替换 `order.created` 的追加** |

因此：

- **P0/P1 的投影只对经过 `Store.appendEvent` 的写入保证同步。** 只要 witness 写入尚未接入生产，这个范围就是当前的完整生产范围。
- **在任何 witness/creation 写入接入生产之前，必须先把它并入 `appendEvent` 的折子，或明确禁用投影。** 这是 S7 的前置门，不是备注。
- 读路径不假设某条写路径已接线：见下面的失效判据。

失效判据（初稿只用 `fstat().size`，评审指出这看不见**同尺寸替换、原地改写、截断后重写**）。改为与 `journal-index.ts:81-83` 同级的签名：

```
signature = dev:ino:size:mtime:ctime
```

`thread_journal` 存 `signature` 与 `appended_bytes`。读路径：

1. 签名不符 → 视为 stale，回退扫描，并丢弃该 Thread 的投影行（不是"信任到下次"）。
2. 签名相符但 `appended_bytes !== size` → stale，回退扫描。
3. 只有在**两者都相符**时才用投影作答；任何一次作答仍要对原文复验（见 §3.1 的 `eventId` 回验）。

这比初稿严格，也意味着 S7 不能删 `journal-index` 直到投影自带同等判据并有同夹具。**§5 R4 的工作量断言依赖 `journal-index` 的计数器，故 S7 本轮删 `journal-index` 的计划作废。**

写入顺序与崩溃窗口不变（append → 同调用内 upsert），但现在的正确性论据是签名而不是尺寸：

```
appendEvent(file, env):
  1. 冲突检查（投影命中且非 stale 才用唯一索引；否则回退扫描，fail closed）
  2. append 一行
  3. 同一同步调用内 upsert 投影行 + 更新 signature/appended_bytes
```

重建：`rebuildProjection(threadFile)` 从 journal 全量重放，复用 `domain/thread-state.ts`。重建必须**幂等**，且对同一签名产出同一行。

### 2.2 被否决的备选

| 备选 | 否决理由 |
| --- | --- |
| 直接把 journal 换成 SQLite 表（P2 一步到位） | 一次改动最大，且会把 C/D 的验收集中和存储切换耦合；出问题无法二分定位。 |
| 让投影成为授权证据 | 违反 v2 §3.2，且投影可重建意味着它可以被伪造；授权必须对原文。 |
| 加更多内存缓存/更大索引 | 这正是过去 6 轮的做法，账本证明它不产生净减，且内存无界。 |
| 先拆包（#325） | 纯搬移，零净减零性能，且 B 落地后要重拆。 |

---

## 3. 目标结构（在现有包内落，不新建包）

不新造 npm 包。`packages/daemon/src/` 内部按依赖方向分层，用 lint 规则（本轮新增）守住方向：

```
server.ts / index.ts        组合根与传输
      │  ↓ 只依赖
application/                命令与查询（order / delivery / roster / query）
      │  ↓ 只依赖窄接口
domain/                     纯规则（已有 thread-state、order-result、settlement…）
      │  ↓ 只依赖
store.ts (port) → projection.ts (派生读模型) / journal.ts (追加写)
```

### 3.1 第一刀：`OrderFacts` 窄查询接口（已收窄适用范围）

这是本轮**唯一**要新写的抽象层。评审指出初稿把"具名查询"当成了"所有 journal 读"的替代，这会误导实施者。准确范围：

- `OrderFacts` **只覆盖"最后一条匹配行"这一形状**，即 `daemon.ts` 的 18 处 `findLastEvent`。
- `readOrderEvents`（13 处）、`readEvents`（5 处）、`readEventsSince`/`readEventsTail`/`readEventsPage`/`readEventsFromOffset`/`readEventsAfter`/`readMatchingEvents`（共 6 处）、`readOrderResultMarkers`/`readOrderClose`/`findEventById`/`getOrderAssignment`（9 处）**不在本接口内**。它们要么返回事件列表，要么有专门的窄方法。
- 评审还指出两处热路径**必须进第二批**，不能留到后面：`closingEvent → readOrderClose`（每个入站事件都跑）与 `missingAssignmentEvidence`（1/2 认证 Host 事件都跑）。它们不在 18 处之内，是本轮之后的第一优先级。

所以"把 106 处收敛成具名查询"的说法作废；实际是：**先收敛 18 处 `findLastEvent`，并单独量测 `readOrderClose` 与 `missingAssignmentEvidence`。**

已实测的谓词形状（`daemon.ts` 全部 18 处 `findLastEvent` 调用点）：

| 形状 | 出现次数 | 具名查询 |
| --- | ---: | --- |
| 最后一条 creation（`order.created`/`order.replaced`，按 orderId） | 7 | `creation(orderId)` |
| 最后一条 `order.delivered`（可带 agent/host/protectedIdentity） | 3 | `delivery(orderId, agentId, host?, protected?)` |
| 本 Thread 的 clarification answer creation | 3 | `clarificationAnswer(threadId)` |
| 重复 report 检测（`order.reported` + agent + text） | 2 | `reportExists(...)` |
| `order.overridden` final | 1 | `overridden(orderId, agentId)` |
| `subthread.closed` 去重 | 1 | `childClosed(childThreadId)` |
| 结果标记（有无 report、最后 final 的 at） | 1 | `resultMarkers(orderId)`（已存在） |
| 其余（clarification question / final reply / replacement lineage） | 3 | 各自的具名查询或循环内 `creation()` |

18 处全部落在具名查询内，见 §10 的逐行表。**规则**：具名查询必须能用投影表的索引回答；不在本接口内的读（事件列表、分页、SSE 尾）保留原方法，并各自单独量测。

### 3.2 投影表设计（P0）

只建**影响正确性**的派生列，不做全量镜像：

```sql
-- 每 Thread 一行：journal 的行尾偏移，用于 stale 检测与增量重建
thread_journal(thread_id PK, file TEXT, appended_bytes INTEGER, lines INTEGER, updated_at INTEGER);

-- 每 Order 一行：只存"最后一条"证据，因为所有查询都是 last-wins
order_facts(
  order_id PK,
  thread_id, host,
  creation_event_id, creation_at,
  last_final_event_id, last_final_at,      -- resultMarkers 的一半
  has_report INTEGER,                      -- 另一半
  closed_status, closed_event_id, closed_at,
  assignment_id, assignment_event_id       -- getOrderAssignment 的唯一键路径
);
CREATE UNIQUE INDEX order_facts_assignment ON order_facts(assignment_id) WHERE assignment_id IS NOT NULL;

-- 每 (order, agent, host) 一行：投递/回复/decline 的最新事实
order_targets(order_id, agent_id, host, delivered_event_id, delivered_at,
              last_reply_event_id, last_reply_at, last_decline_event_id, ...,
              PRIMARY KEY(order_id, agent_id, host));
```

**明确不建**：完整事件表（那是 P2）、正文、搜索结果（FTS 已有）、展示层投影。

一致性：`appendEvent` 尾部一个同步 `upsert`；P1 的启动补齐按 `thread_journal.appended_bytes` 做**有界续读**（只读新字节），取代今天的整库扫 + 全量 backfill。

---

## 4. 切片与放行条件

每片：spec 片段 → 独立评审 → plan → TDD → 一笔 commit。**后一片不得在前一片未过门时开始**（除明确标注"可并行"的）。

| # | 切片 | 交付 | 放行条件（硬门） |
| --- | --- | --- | --- |
| **S1** | 测试等价基线 | 把现有 journal 读行为抽成一组**行为夹具**：给定 journal 字节，期望的 `OrderFacts` 答案。不改产品。 | 夹具覆盖 53 处调用点里所有不同谓词形状；对现有实现全绿。这是 S2 的对照臂。 |
| **S2** | `OrderFacts` 接口 + 扫描实现 | 新接口的**扫描实现**（直译现有谓词）。53 处调用点逐处改为具名调用（可分批）。 | 全量测试绿；每处改动有"同一字节 → 同一答案"的对照；无行为变化。 |
| **S3** | 投影表 + 同步 upsert | 建表；`appendEvent` 尾部 upsert；stale 检测。**读路径仍走 S2 的扫描实现**。 | 注入 SIGKILL 于 append 与 upsert 之间：重启后 stale 被识别、回退扫描、结果正确。投影行与重放结果逐字段一致，用**对抗性**夹具（重复 creation、歧义 assignment、替换链、`at: 0`、畸形行、同尺寸替换、截断后重写），不是随机抽样；prune 后无幽灵行；新旧库迁移矩阵见 §9.1。 |
| **S4** | 具名查询改走投影 | `OrderFacts` 的实现从扫描切到投影；扫描保留为 fallback。 | 同夹具逐条等价；命中投影时 `readBytes` 有界（计数器证明，不用时钟）；任一不确定回退扫描。 |
| **S5** | 写入路径去全扫 | `appendEvent` 的冲突检查改走唯一索引 + 回读比对；`O(n)` → `O(log n)`。 | 同 ID 同内容通过、同 ID 不同内容抛错、并发追加、外部追加、破坏尾行各有用例；与旧实现同一输入同样结果。 |
| **S6** | 启动恢复有界化 | 用 `thread_journal` 游标做增量补齐；退役 `backfillSearchIndex`/`backfillThreadParticipants` 的全量扫。 | 1 万 Thread 的启动成本曲线（报告非门禁）；中断后续跑；未终结投影只扫一次。 |
| **S7** | 退役清单（已按评审缩小） | 删旧 backfill、`commitPendingEvents` 与对应测试。**保留** `journal-index.ts`、`confirmAssignmentAppend`、`pending_events`、`noLock` 直到 P2 切换（witness 写入一旦接线就绕过 `appendEvent`，删这些会让投影静默过期）。 | 每删一项列出替代覆盖；全量测试绿；`typecheck` 绿。witness 写入路径若已接线，先并入 `appendEvent` 再谈退役。 |
| **S8** | C/D 收敛 | 用事务重写 C（outbox 一行）和 D（ingress key 一行）的**隔离夹具**；真实入口接线仍按各自门禁。 | 现有 C/D 负对照全部翻转；真实入口断言见 §6。 |
| **S9** | 隔离演练（P2） | 隔离 home 中的 SQLite 权威候选 + 严格导入 + 停写对账。**不碰生产 home，不切权威。** | `docs/specs/2026-12-04-order-storage-slice.md` 的验收矩阵全过。 |

**依赖**：S1 → S2 → S3 → S4 → S5 → S6 → S7；S8 依赖 S3；S9 依赖 S1–S7。S1 与 S9 的准备可并行。

**本轮实际执行目标**：S1–S5 完成并提交；S6 若有余量则做；S8 只做隔离夹具；S9 只做设计确认，不做实现。未完成的切片如实留到下一轮，不降级验收。

---

## 5. 上一轮遗留的决定（Round 82 Rulings）

| # | 上轮结论 | v3 的决定与理由 |
| --- | --- | --- |
| R2 "消费者" | 三个入口（HTTP/Agent/Observer）汇到同一个 `readOrderResult` | 确认。S2 改动此处时，仍只保留一个结果组装实现，不拆三个 interface。 |
| R3 时间戳用例走 HTTP 而非 Agent RPC | 上轮选择"最省事" | **改为**：`finalReplyAt` 属于**结果契约**，不只属于 HTTP。S2 把它固化进 `OrderFacts.resultMarkers()`，并在**两个入口**（HTTP 结果路由 + Agent RPC 的等价位）各留一条断言。理由：单一所有者原则——一个事实不能只有一条入口测试，否则另一入口改动时无人发现。 |
| R4 确定性工作量断言 | 上轮钉 `markers 1 次 / findLastEvent 0 次`（spy 具体 helper） | **改为**：钉**下层计数器**（`Store` 的 `readLines`/`readBytes`）+ 具名查询调用次数。理由：spy helper 会被"换实现做同一遍扫描"骗过；计数器不会。 |
| Minor: `lastEvent` 零调用与快路径耦合 | 留档 | S2 删掉该断言，改为 S4 的"投影命中时 readBytes 有界"，不依赖任何具体 helper。 |
| Minor: `declineAddress` 第二参数名 `at`（实为 `ThreadMeta`） | 留档 | 本轮顺手改名为 `meta`。零风险，避免误读。 |
| Minor: metrics 测试 null 分支生产不可达 | 留档 | 保留但注明"仅测试可注入"；S6 后若 `journalIndex` 被删，该分支随之消失。 |

---

## 6. 验收：性能、减量、可靠性

### 6.1 100× 的适用范围（不外推）

只对**本可索引、却按历史线性扫描**的工作宣称倍数，且必须绑固定负载 + 对照臂 + 读数计数：

| 场景 | 固定负载 | 门禁 |
| --- | --- | --- |
| assignment 点查 | 10,000 事件 Thread，同一 assignment 重复查 | 读行数 ≤ 常数（不随事件数增长）；`readBytes` 计数可证 |
| append 冲突检查 | 同上 | 同上；写入总时长斜率不随历史增长 |
| 精确 Order 结果 | 10 万事件 Thread，早期 Order | 同上 |
| 启动恢复 | 1 万 Thread | 只读游标之后的字节；报告曲线，不作 CI 断言 |

**不宣称**：全系统 100×、整单提交、模型调用、跨 Host 往返（RTT 下限）、冷盘首读。

### 6.2 减量账本

逐片记录：删掉了哪套状态/兼容分支/夹具，替代覆盖在哪里。**不以 LOC 配额删代码。** §1(b) 的 2,370 / 2,250 是**上限估计**，每片只记实测。

### 6.3 可靠性（无人值守合同）

注入四类故障，核对"未受影响范围继续服务、可恢复积压归零、内存与队列回落"：进程中断（append 后/upsert 前）、磁盘写失败、投影落后、外部追加。健康页必须能回答：投影是否 stale、最老积压多久、是否在等确认。

### 6.4 测试减量的红线

只有"**同输入、同前置事实、同承诺、同失败观察**"才可共享断言。保留：TLS 信任隔离、真实 runtime/安装包、跨 Host、崩溃点、取消、exact ID、快照权限、非空运行证明。删测试必须写明替代覆盖。

---

## 7. 风险

| 风险 | 处置 |
| --- | --- |
| 投影与 journal 不一致 | 只用 `fstat` 行尾偏移判定；任一不符回退扫描；S3 有 SIGKILL 用例。 |
| 投影 upsert 拖慢写路径 | 一次同步 upsert 是常数成本；S5 有写入斜率门禁；若实测变慢，回退到"写后异步投影 + stale 标记"（设计已留口）。 |
| S2 触碰 53 处调用点引入行为漂移 | 分批 + 每批跑全量；S1 夹具是对照臂；不允许"顺手改语义"。 |
| S6 启动曲线与预期不符 | 报告而非门禁；不达标就留在 S6 记录里，不假装完成。 |
| 切换（P2）失败 | 只支持向前修复；切换前停写 + 备份 + 对账，独立授权。 |

---

## 8. 本轮明确不做

- 不改协议、TLS 信任、授权规则、关闭选择语义。
- 不碰生产 `~/.cafe`；演练只用隔离 home。
- 不新建 npm 包（#325 的拆包留到 B 落地后再评估）。
- 不承诺全仓 −47%；只按退场台账记实测。
- 真实权威切换只做隔离演练，切换日单独授权。

## 9. 独立评审记录与处理结果

评审者：独立子代理（ecc:architect），2026-12-06。结论：**方向对（SQLite 查询权威），但初稿有三处硬伤，必须先修订再进入计划。**

| 评审发现 | 严重度 | 处理 |
| --- | --- | --- |
| "单一 journal 写入口"不成立：`journal-witness.appendWitnessedFrame` 是第二个写者，C/D 计划让它接管 `order.created` | CRITICAL | §2.1 改为"投影只保证 `appendEvent` 范围"，并把 witness 并入或禁用投影列为 S7 前置门。 |
| 失效判据只用 `size`，看不见同尺寸替换/原地改写/截断 | CRITICAL | §2.1 改为 `dev:ino:size:mtime:ctime` 签名，与 `journal-index.ts:81-83` 同级；签名不符即丢投影行并回退扫描。 |
| `106 处` 数字错、`22` 个形状错、`appendEvent` 的 O(文件) 只在索引未命中时成立 | IMPORTANT | 全篇改为实测 53/49，形状表按 §10 的 18 行；§3.1 收窄为只覆盖 `findLastEvent`。 |
| "事务塌缩 C/D"过度声明 | CRITICAL | §1(c) 改为逐门禁对照表：能替代 B、D、C 的顺序；不能替代 C 的跨进程投递与身份事实；P0/P1 不存在跨库事务。 |
| S7 删 `journal-index` 与 §5 R4 依赖其计数器矛盾 | IMPORTANT | S7 保留 `journal-index`、`confirmAssignmentAppend`、`pending_events`、`noLock` 到 P2。 |
| 缺 6 类门禁：并发写者/同尺寸替换、prune 清投影、Root 中继隔离、新旧库 schema 迁移、no-LF 偏移口径、对抗性夹具 | IMPORTANT | 全部补进 §9.1 的硬门列表。 |
| `OrderFacts` 是错的第一个接缝：它只覆盖 last-wins，服务不了 13 处 `readOrderEvents`、分页、SSE 尾 | IMPORTANT | 承认其范围，不作为删读层的依据；真正的读层删除要等事件表（P2）。另立 `readOrderClose`/`missingAssignmentEvidence` 为第二优先级。 |

评审判定本轮的"100×"应只相对冷读/未索引路径，不能相对暖索引（0.042 ms）。§6.1 已按此措辞。

### 9.1 评审补充的硬门（缺一不可）

1. **并发写者与同尺寸替换**：第二个进程追加、`rename` 覆盖同尺寸文件、截断后重写，都必须被签名判据识别并回退扫描。
2. **prune 清投影**：`store.ts` 的 `deleteThreads` 必须在同一事务里删 `order_facts`/`order_deliveries`/`thread_journal`/`subthread_closed`；重建不得为不存在的文件复活行。
3. **Root 中继隔离**：Host B 追加的事件只按 B 的字节更新 B 的投影；不得在 A 的投影上作答。
4. **schema 迁移**：旧库开新码、新库开旧码、以及"有界 backfill 未完成就开始服务"三种情形都是硬门，不是报告项。
5. **no-LF 偏移口径**：`store.ts:740` 会在缺失 LF 时补一个分隔符；`appended_bytes` 必须写明是否含它，并有对应用例。
6. **对抗性夹具**：重复 creation、歧义 assignment、替换链、`at: 0`、畸形行、无 LF 尾，逐个进 `tests/order-facts.test.ts` 与投影等价表（不是随机抽 100 个 Thread）。

---

## 10. 评审前自查：18 处 `findLastEvent` 的完整分类

（供评审者对照，避免重复劳动。）

| 行 | 谓词形状 | 具名查询 | 备注 |
| ---: | --- | --- | --- |
| 1600 | reported + agentId + text | `reportExists(orderId, agentId, text)` | 去重 |
| 4219 | created + clarificationRecipient | `clarificationAnswer(threadId)` | |
| 4314 | created + orderId | `creation(orderId)` | |
| 4443 | created/replaced + orderId | `creation(orderId)` | |
| 4803 | created/replaced + orderId（循环向上走替换链） | `creation(orderId)` × 深度 ≤ 64 | 每步一次点查 |
| 5650 | subthread.closed + childThreadId | `childClosed(childThreadId)` | 需按子 ID 索引 |
| 6109 | created/replaced + orderId | `creation(orderId)` | |
| 6119 | created + needsHuman + orderId | `clarificationQuestion(orderId)` | |
| 6138 | created/replaced + threadId + orderId | `creation(orderId)` | |
| 6236 | delivered + orderId + threadId + host + eventHostId + agentId + assignmentId | `delivery(...)` | |
| 6254 | 同上，assignmentId 精确 | `delivery(...)` | |
| 6573 | overridden + final + targetAgentId | `overridden(orderId, agentId)` | |
| 6579 | delivered + orderId + host + agentId + protectedIdentity | `delivery(...)` | |
| 6650 | created/replaced + orderId | `creation(orderId)` | |
| 6772 | created + clarificationRecipient + from.host | `clarificationAnswer(threadId)` | |
| 6986 | replied + final（经 orderReplyView） | `finalReply(orderId)` | |
| 7672 | reported + source=operator + text | `reportExists(..., source)` | |
| 8597 | created + clarificationRecipient | `clarificationAnswer(threadId)` | |

**没有无法归类的一次性谓词。** 全部 18 处落在 8 个具名查询内，其中 `creation` 5 处、`clarificationAnswer` 3 处、`delivery` 3 处、`reportExists` 2 处、其余各 1 处。这是 S1/S2 夹具需要覆盖的完整集合。
