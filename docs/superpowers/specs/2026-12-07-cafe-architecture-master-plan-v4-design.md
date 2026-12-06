# Cafe 架构演进总纲 v4（Round 85）

日期：2026-12-07。状态：Phase 1 已实现并验证；独立评审记录见 §9。
前篇：[v3 总纲](2026-12-06-cafe-architecture-master-plan-v3-design.md)、[P2 设计](2026-12-07-cafe-p2-authority-design.md)、[路线图](../../specs/2026-12-04-cafe-architecture-roadmap.md)、[handoff §5](../../handoff/handoff.md#5-waiting-on-the-user-start-the-next-session-here)。

## 0. 这份文档要解决什么

v2 跑了六轮（R77–R82），v3/P2 跑了三轮（R83–R85 前）。账本说得很清楚：

| 指标 | R80 起点 | R84 末 | Δ |
| --- | ---: | ---: | ---: |
| 产品 TS/TSX | 41,570 | **43,206** | +1,636 |
| 测试行 / 文件 | 34,856 / 276 | **36,714 / 290** | +1,858 / +14 |
| `daemon.ts` | 9,218 | **8,993** | −225 |
| `store.ts` | 1,758 | **2,503** | **+745** |

九轮里做出来的东西都是真的（journal 索引、SSE 有界写、具名事实、派生投影、事件表、严格迁移）。但每一轮都在**加一条更便宜的臂**，没有一轮删臂。结果是同一条事实最多有四个所有者：

```
事件 ──┬── JSONL 文件          （旧权威；扫描 / 反向读 / 字节偏移）
       ├── journal-index       （内存偏移索引；8 MiB 上限后整块失效）
       ├── order_facts 等投影   （派生行 + 文件签名判据 + 字节回读）
       └── events 表            （R84 新增；只存 json，读时解析）
```

每个读点还有"命中不了就回退扫描"。一次 append 现在要：冲突检查（索引或整文件扫）→ 文件追加 → 折叠投影（事务）→ 事件表提交（事务）。于是**每条臂都要自己的等价表、崩溃语义、健康计数和测试**——测试膨胀和代码膨胀是这条乘法的利息，不是独立的问题。

**v4 的唯一论点：删臂，而不是把臂做快。** 目标形态是"一个事实、一个所有者、一个写入口、一个读实现"：

```
事件 ─── events 表（唯一权威；行内带具名查询需要的列 + 索引）
              └── JSONL 导出（审计 / 备份；带 export_seq 水位；可滞后、可补齐）
```

在这一口径下，能诚实地承诺：

- **产品行数**：Phase 1 完成后可删约 **2,300–2,800 行**（`journal-index` 338 + 投影与折叠 ~430 + 扫描读路径 ~350 + 迁移后的双写/字节偏移分支 ~200 + 相关 debug/健康面 ~150 + 五处无条件扫描 ~200，扣除新增 SQL 与导出器约 700–900）。全仓 −5~7%。**不给"删一半"的配额**：剩下的 35k 行主要是 CLI/Web/五套 runtime 适配的入口与交互，删除它等于删产品功能。
- **测试行数**：Phase 1 完成后可删约 **4,000–5,500 行**（`journal-index`、`store-journal-index`、`order-projection*`、两个 backfill、`k1b-*` 的格式断言、`store-event-auth` 的 pending 块，以及等价表的旧臂）。测试才是减量的大头。
- **性能**：只对"本可索引却线性扫描"的工作宣称数量级。R83/R84 已实测 100k 事件精确读 199 ms → 0.25 ms。Phase 1 把**所有**读点搬到 SQL（含 `readEventsPage` 的深页、启动 `recover()`、`readMatchingEvents` 的候选收窄），并把写路径的冲突检查从"整文件/索引"改成唯一键，使**读与写的成本阶都不再随历史增长**。全系统 100× 不成立（模型时间与跨 Host RTT 是外部项），不写进验收。
- **无人干预**：一条事实只有一个写入口，崩溃窗口只有"提交前 / 提交后"两种，导出可补齐，迁移可重入。删除 `pending_events` 暂存 + `replayAssignmentEvents` 重放这条"缺证先放着、等补齐再重放"的整类故障。

## 1. 已由用户拍板的决定（2026-12-07）

1. **方向 A：单权威 + 单内核。** 先把存储臂合成一张表并删旧臂，再抽 `OrderCore`，再收敛入口客户端。不选"只收敛存储"（B），因为它把 R84 的过渡桥当终点，四臂仍在；不选双轨重写（C），因为它会丢掉十几轮才抠出来的取消、重启、精确历史和权限边界。
2. **JSONL 最终定位：导出，允许滞后。** SQLite 是唯一权威；JSONL 由导出器按水位追平，健康页显示滞后。因此所有按字节偏移读文件的消费者删除，`journalSize` 不再承载语义。
3. **目标形态仍是单租户产品化 + 预留多租户接缝**（R84 决定不变）：所有数据在 `Store(home)` 之下，旁路消失，主键不假设全局身份。
4. **本轮的实现范围**：v4 总纲 + 独立评审 + **Phase 1 全部实现并验证**。Phase 2–5 给出已评审的设计边界，留待后续轮次；不半途接线。
5. **纪律不变**：每片 spec → 独立评审（陌生构建者视角）→ plan → TDD → 验证 → 一笔 commit；生产 `~/.cafe` 迁移与 push 各自单独确认。

## 2. 目标结构

```
server.ts / index.ts                  组合根与传输
      │  只依赖
application/  (本轮仍寄居 daemon.ts)   命令与查询编排
      │  只依赖纯规则与窄端口
domain/  thread-state, order-result, settlement, assignment-evidence（已有）
      │
Store ─ events（唯一读模型，行内带列与索引）
      ├─ threads / registry / artifacts / host_* / recipient_*（元数据，已是 SQL）
      ├─ order_assignments（唯一键，冲突检查）
      └─ journal_export（export_seq 水位）+ 导出器
```

依赖方向用 lint 规则守住（Phase 5）。`Store` 仍是唯一存储门：`daemon.ts` 的读调用点不改签名，`Store` 把 `file` 解析成 `threadId` 后走 SQL。

**多租户接缝**（不变，三条可验证约束）：
1. 业务数据都在 `Store(home)` 之下，`home` 是隔离单位。
2. 任何直接打开 SQLite / JSONL 的旁路必须消失（本轮删除 Connector CLI 的直连写入口，见 §5）。
3. `events` 主键 `event_id` 由协议保证唯一；加租户只需加列与复合索引，不重建语义。

## 3. Phase 1：单权威（本轮的实现范围）

### 3.1 `events` 成为唯一读模型

```sql
CREATE TABLE events (
  event_id     TEXT PRIMARY KEY,
  thread_id    TEXT NOT NULL,
  order_id     TEXT NOT NULL,
  seq          INTEGER NOT NULL,          -- 每 Thread 单调，事务内 SELECT MAX+1
  at           INTEGER NOT NULL,
  host         TEXT NOT NULL,
  event_host_id TEXT,
  json         TEXT NOT NULL,             -- 原文，逐字节保留；授权与呈现仍读它
  -- 以下为具名查询的抽取列。全部由 appendEvent 在同一事务写入，不来自后续折叠。
  type         TEXT NOT NULL,
  agent_id     TEXT,
  assignment_id TEXT,
  previous_order_id TEXT,
  target_agent_id TEXT,
  child_thread_id TEXT,
  from_host    TEXT,
  clarification_recipient TEXT,
  source       TEXT,
  text_hash    TEXT,
  needs_human  INTEGER,
  final        INTEGER,
  audit_only   INTEGER,
  awaiting_owner INTEGER,
  protected    INTEGER,
  status       TEXT
);
CREATE UNIQUE INDEX events_thread_seq ON events(thread_id, seq);
CREATE INDEX events_order_seq        ON events(order_id, seq);
CREATE INDEX events_type_order_seq   ON events(type, order_id, seq);
CREATE INDEX events_assignment       ON events(assignment_id) WHERE assignment_id IS NOT NULL;
CREATE INDEX events_previous         ON events(previous_order_id) WHERE previous_order_id IS NOT NULL;
CREATE INDEX events_child            ON events(child_thread_id) WHERE child_thread_id IS NOT NULL;
CREATE INDEX events_text             ON events(order_id, text_hash) WHERE text_hash IS NOT NULL;
CREATE INDEX events_at               ON events(at);

-- 取代 thread_journal：只留导出水位与文件路径，不再有签名/字节游标/complete。
CREATE TABLE journal_export (
  thread_id  TEXT PRIMARY KEY,
  file       TEXT NOT NULL,
  export_seq INTEGER NOT NULL DEFAULT 0,  -- 已写入 JSONL 的最大 seq
  updated_at INTEGER NOT NULL
);
```

**抽取列的口径**（每条有对应测试）：`type` 取 `env.event.type`；`agent_id`/`assignment_id`/`previous_order_id`/`target_agent_id`/`child_thread_id`/`status`/`source`/`needs_human`/`final`/`audit_only`/`awaiting_owner`/`protected`/`clarification_recipient` 按事件类型从 `env.event` 的既有字段直取，**不做推断**；`from_host` 取 `env.event.from?.host ?? env.event.order?.from?.host`（`order.created` 走后者）；`text_hash` = `sha256(env.event.text)`，只在 `order.reported` 上写。任一字段缺失写 NULL。抽取器是一个纯函数 `eventColumns(env)`，与 `appendEvent` 同文件，单测直接对它跑全事件类型矩阵——这是唯一新增的"形状"代码。

**为什么不建 `order_facts` 投影**：每一条具名查询都是 `WHERE 抽取列 AND order_id ORDER BY seq DESC LIMIT 1`，带索引后是 O(log n)。投影当年存在是因为"日志没有列"；有了列，它只是同一事实的第二份缓存，必须带签名判据、折叠和重建——正是要删的东西。`order_deliveries` 同理（`type='order.delivered' AND order_id AND agent_id AND host ORDER BY seq DESC LIMIT 1`）。`subthread_closed` 成为 `events_child` 索引上的一次点查。

### 3.2 写路径：事务先提交，导出后追平

```
appendEvent(file, env):
  1. 计算 assignments（既有规则）
  2. BEGIN IMMEDIATE
       a. 冲突检查：order_assignments 唯一键（无回退扫描；缺失行即无冲突）
       b. INSERT INTO events(...)   -- event_id 相同且 json 相同 → no-op；不同 → conflict
       c. UPSERT order_assignments
     COMMIT                      ← 提交点。此后事件存在。
  3. 导出：把 seq > export_seq 的行按序 append 到 JSONL，更新 export_seq
     （失败只记日志 + 计数器，不影响第 2 步结果）
  4. 返回 lineBytes（导出成功时）或 0（导出未完成）
```

- **提交点是 SQLite 事务。** 不存在"文件写了、库没写"的窗口，`reconcileEventsTail` 随之删除。
- **导出幂等。** 重复执行只会跳过已导出的 seq；导出中途崩溃，重启从 `export_seq` 续写。导出行 = `json` 原文 + `\n`，与历史文件逐字节一致。
- **导入与导出水位分开（评审后修订）。** `imported_signature`/`import_offset` 只由导入推进，`export_seq`/`exported_signature` 只由导出推进。导入**不**把 `export_seq` 抬到 Thread 的 `lastSeq`，只抬到"文件里实际存在的最大 seq"——否则一次失败的导出会被永久标记为已完成，JSONL 审计文件从此缺行。
- **同步性**：默认在 `appendEvent` 返回前尝试导出（一次 `appendFileSync`，成本与今天相同），所以现有的直接读 JSONL 的测试与运维脚本看到的行为不变；但**没有任何正确性依赖它**，定时器与启动会补齐。后续可把导出移到 worker，无需改语义。
- **`journalSize` 删除**，两个消费者改 `seq`：
  - replacement append（`daemon.ts:6345`）：用 `store.lastSeq(threadId)` 作为"追加前位置"，用于 follow-up 投影进度。
  - follow-up `bytesBefore`/`bytesWritten`（`daemon.ts:6373`）：改为 `seqBefore`/`seqAfter`；`followup_projection_progress` 的 `offset` 列语义改为 seq，旧行（`offset` 是字节）在迁移时清零重放一次。
  - `readEventsFromOffset(file, offset, …)` → `readEventsFromSeq(threadId, seq, limit)`；`perf`/introspection 的调用点同步改。
- **`pending_events` **不**在本阶段删除（自查修正）。** 初稿把它当成"绕开日志/行中间态"的补丁，这是错的。实测其真实职责：一条 relay 事件到达接收 Host 时，它的 `order.assigned` / `order.delivered` 证据可能还没到（push 中继不保证同一 Thread 的跨 Host 到达顺序），暂存 + 证据到位后重放是唯一不丢该事件的路径。删除它会静默丢事件，除非同时保证跨 Host 有序。
  因此 `stagePendingEvent` / `listPendingEvents` / `removePendingEvent` / `pendingDependentThreads` / `replayAssignmentEvents` **Phase 1 原样保留**，只在 Phase 2（游标复制，按 `(origin_host, seq)` 有序拉取）落地后退役——那时"证据先于事件到达"由构造不可能发生。§4.1 把这一条列为 Phase 2 的硬门。

### 3.3 读路径：一个实现

| 方法 | 实现 |
| --- | --- |
| `readEvents(file)` | `SELECT json WHERE thread_id ORDER BY seq` |
| `readOrderEvents(file, orderId)` | `WHERE order_id=? OR previous_order_id=? ORDER BY seq`，再按"最后一条 creation 起"截窗（规则不变） |
| `readOrderClose` | `type='order.closed'` 或 `(type='order.replaced' AND previous_order_id=?)`，取 seq 最大 |
| `readOrderResultMarkers` | 由新到旧两标记（report + 最后 final at），两标记都见到才停 |
| `findEventById` | 主键查，校验 `thread_id` |
| `readEventsPage` | 隐藏心跳；`hasMore` = 保留 limit 条后仍存在可保留事件；`before` 按 eventId → seq。**注意两个精确语义**：①`hiddenHeartbeats` 只计算"从尾部向前到停止点之间"被跳过的条数，不是全 Thread 的心跳总数；②`before` 游标指向的那条事件本身不计入页也不计入 `hiddenHeartbeats`。SQL 用 `seq DESC, LIMIT limit+1` 加一个"是否还有可保留行"的存在性查询，`hiddenHeartbeats` 用 `COUNT(heartbeat) WHERE seq BETWEEN stopSeq AND lastSeq`。三条都有对照测试。 |
| `readEventsSince` | **不是** `at >= ?`。旧语义：从尾部向前，遇到第一条 `at < since` 即停，返回其后缀（因此"事件按到达序追加、时钟可能偏移"时行为仍然正确）。SQL 等价：`WHERE thread_id=? AND seq > (SELECT COALESCE(MAX(seq),0) FROM events WHERE thread_id=? AND at < ?)`，即"最后一条早于 since 的事件之后的所有行"。**若写成 `at >= since` 会在乱序时钟下丢事件**，这是本轮最容易写错的一条。 |
| `readEventsAfter` | 锚点 seq；`seq > anchor LIMIT max+1`，超限返回 `found:false` |
| `readEventsFromSeq` | `seq > ? LIMIT n` |
| `readMatchingEvents` | 谓词是任意 JS 函数，**不能下推 SQL**。SQL 只做候选收窄（`thread_id` + 可选 `type IN (...)`），再在内存过滤；`readBytes` 按实际读出的 json 字节计。它的成本门禁单列，不并入"常数读"门。当前唯一调用点是 prompt history（只看 creation/replaced/final reply），因此候选集可收窄为 `type IN ('order.created','order.replaced','order.replied','order.final-accepted','order.overridden')`。 |
| `getOrderAssignment` | `event_assignments`（子表，含 replacement 携带的数组）按 `(thread_id, assignment_id)` 取候选，回读 `events` 的 json 复核；歧义仍在同 assignmentId 全部出现上判定 |
| `journalSize` | **删除** |

删除：`scanBackward`、`readFileEvents`（仅保留给导入器，改名 `readJournalFile` 并只在 `events-migration.ts` 可见）、`JournalIndex`（整个文件）、`readEventsFromOffset`、`readAtOffsets`/`eventOffset`/`threadJournalRow`/`projectionCoversFile`/`threadJournalComplete`、`rebuildOrderProjection`/`projectEvent`/`writeOrderFact`/`readOrderFact`/`writeOrderDelivery`/`readOrderDelivery`/`subthreadClosedRow`、全部 `debug*Projection*`。

`OrderFacts` 只剩一个实现 `SqlOrderFacts`：每个方法一条 SQL（`ORDER BY seq DESC LIMIT 1`）。`ScanOrderFacts` 删除；`tests/order-facts.test.ts` 保留行为表，但改为"写一个 Thread 的字节 → 断言 SQL 答案"，不再跑两臂。`ProjectionOrderFacts` 与 `deliveryEvidence`/`clarificationAnswer`/`reportExists`/`overridden` 的无条件扫描全部消失。

### 3.4 迁移：懒惰、按需、不阻塞（自查后改写了本节）

初稿打算"启动时后台全量导入 + 读时按需导入"两套路径。读代码后改为**只有一条路径：按需导入**。

**不变式**：`Store` 的每个读写入口先确保该 Thread 已导入。

```
ensureImported(file):
  signature = stat(file)                      // 每次访问一次 stat，不是一次进程
  if signature == journal_export.imported_signature: return
  page = readJournalFile(file, from = importOffsetOf(...), maxBytes = 2 MiB)
  one transaction: upsert rows, advance import_offset/imported_size/prefix_hash
```

- `appendEvent` 与每个读入口都先调它。签名未变时只付一次 `stat`。
- **导入是有界分页的（评审后修订）。** 一次访问最多读 2 MiB 的完整记录；更长的文件在后续访问里续读。`import_offset` 让续读从上次的整行边界开始。
- **续读只在"文件的已导入前缀未变"时成立。** 判据是 `prefixHash(file, import_offset)`，不是尺寸：一次短改长、或同长度的原地重写都会让前缀不同，此时从 0 重导（幂等）。这是唯一会整文件重读的情形，也是评审指出的"尺寸判据看不见同尺寸替换"的正面修补。
- 未导入 Thread 的第一次读是 `O(文件)`；这是历史数据的一次性代价，不是每次启动。`recover()` 只付 open Thread 的那一次。
- **这同时解决了三件事**：①存量 home 无需"迁移窗口"，第一条访问即导入；②`writeFileSync` 直接写 journal 的测试夹具无需改写——读之前会先导入；③两个 Store 句柄顺序打开同一 home（重启类测试）各自导入一次，幂等。
- `importFile` 逐行解析：完整行插入并计数；**断尾**（末行无 LF 且不可解析）不插入、但导入完成后检查文件是否以 `\n` 结尾，不以则导出器首次追加前补一个分隔 LF（沿用旧 `appendEvent` 的 `separator` 逻辑），并把尾部原始字节复制到 `<file>.torn` 供排查；**中段畸形行**跳过并记 `skipped[]`；**重复 `event_id`** 同 json 幂等跳过、不同 json 记 `conflicts[]` 并跳过该行（旧读路径也跳过坏行，行为一致）。
- `export_seq` 在导入后设为 `MAX(seq)`：这些行本来就在文件里，已导出。
- 不做全库扫描，因此稳态启动成本与 Thread 数无关，只与实际被访问的 Thread 有关。`recover()` 访问 open Thread，其首次导入是分页的；后续启动只付 `stat`。
- 后台不在启动时跑全量迁移；`scripts/migrate-events.ts` 保留为运维工具（`--all` 预热导入），删除 `store.authority` 配置与 `migrateAllThreads` 的启动调用。
- `deleteThreads` 同事务删 `events` 与 `journal_export` 行，并清 `importedOnce`。

### 3.5 健康指标（替换 `eventsAuthority`）

`/api/health.metrics.events`：
- `threads` / `events` / `bytes`
- `exportLagSeq`（所有 Thread 的 `lastSeq - export_seq` 之和）、`exportLagThreads`
- `migration: {done, imported, repaired, skipped, conflicts, blocked}`（`skipped`/`conflicts` 前 5 条明细）
- `readFallbacks`：应为 0；非 0 即是 bug 信号（保留计数以防"某条 SQL 抛错走了兜底"需要定位）

`journalIndex` 字段删除。

### 3.6 Phase 1 的切片与硬门

| # | 切片 | 交付 | 硬门 |
| --- | --- | --- | --- |
| P1.1 | `events` 列 + 索引 + `eventColumns` | schema、抽取器、对全事件类型矩阵的单测 | 每个抽取列与该事件 json 字段逐一相等；NULL 口径明确 |
| P1.2 | 写路径事务 + 导出器 | §3.2；`journal_export` | 同 ID 同 json 幂等、不同 json 抛错；导出失败不影响提交且不推进 `export_seq`；两个 Store 句柄交替写 seq 单调 |
| P1.3 | 读路径全量 SQL + 删旧臂 | §3.3；删 `scanBackward`/`JournalIndex`/投影表 | 每个方法与旧实现同夹具等价（`at:0`、畸形行、断尾、替换链、心跳隐藏、`found:false` 超限）；`readBytes` 为常数；**全量测试绿** |
| P1.4 | 具名事实单实现 | `SqlOrderFacts`；删 `ScanOrderFacts`/`ProjectionOrderFacts` | 行为表全绿；`order-facts.test.ts` 只跑一臂；`readOrderClose`/`deliveryEvidence` 的等价用例 |
| P1.5 | 退役 | 删 `JournalIndex`、投影表与折叠、`journal-witness`、`confirmAssignmentAppend`、`journalSize`、`readEventsFromOffset`、`store.authority` 配置。**保留 `pending_events` 与 `replayAssignmentEvents`（Phase 2 退役）** | 每删一项写明替代覆盖；确认无生产调用方；typecheck + 全量绿 |
| P1.6 | 按需导入 + 健康 + 启动 | §3.4、§3.5 | 干净 home 首次访问导入；断尾补分隔符；中段坏行跳过并可见；重复 ID 幂等/冲突可见；重启后零重扫（计数证明）；存量 60 Thread 的隔离 home 演练 |
| P1.7 | 删除测试 + 账本 | 删绑定旧臂的测试文件；更新 roadmap；删 `scripts/migrate-events.ts` 的 strict/失败语义改为运维 `--all` 预热 | 删除项逐条写替代覆盖；全量绿；净行数实测 |

依赖 P1.1 → P1.2 → P1.3 → P1.4 → P1.5 → P1.6 → P1.7。

## 4. Phase 2–5（设计边界，本轮不实现）

### 4.1 Phase 2：游标复制

现状：跨 Host 是"逐事件 `threadEvent` 推送 + `threadBackfill` 补齐 + witness 三态"，丢 ACK / 重启 / 缺口各有一套代码。目标：每条事件带 `(origin_host, origin_seq)`，每个 Host 对每个 `(thread, origin)` 存一个复制游标；发送方只推进游标，接收方按 `seq` 去重（`events` 主键已保证）。丢 ACK、断线、重启、缺口全部塌缩成"游标没前进 → 从游标续拉"。

硬门：三条链路（Root→子、子→Root、离线直连）在明文与 TLS 下覆盖断线、丢 ACK、进程中断、满载；缺口全部从游标自愈；副本 Thread 的读与授权与源 Host 一致。协议过渡用 capability 门控的"新拉取 + 旧推送"并存一个发布窗口，不硬断代。

### 4.2 Phase 3：`OrderCore`

现状：同一事件的含义有三份实现——实时 `tracking`、重放 `updateMeta`、投影折叠。目标：一个 `reduce(state, event) → {state, effects}`；重启 = 重放 + 只跑幂等副作用；`daemon.ts` 的 347 个方法按 命令/查询/传输/名册/运行时 切分，`Daemon` 只做装配。

硬门：实时与重放对同一故障轨迹（取消、替换、迟到事件、重启）逐项等价；`daemon.ts` 不再持有业务状态机；每切一块，删除对应的 shadow 状态。

### 4.3 Phase 4：客户端收敛

现状：SSE 帧解码已有共享 `CafeSseDecoder`，但等待/取消/附件/结果渲染/重试在 CLI、MCP、Pi、Connector、Web 各一份。目标：一个客户端库，入口只剩参数与呈现适配。保留各入口的授权、等待预算、退出码与文案。

### 4.4 Phase 5：启动/列表/搜索 + 测试体系 + worker

- 列表与搜索的聚合改为 SQL（已在 `threads`/`agent_events` 上）。
- 测试体系：一臂一套；夹具共享（`mkdtemp` 356 处、`waitFor` 697 处文本命中）；CI 门改为确定性计数（读行/字节、进程数、墙钟）。
- **Store worker（可选，带门）**：WAL + 组提交放进专用 worker，主循环不被同步 fs 阻塞。**只有量到事件循环阻塞（`eventLoopLagMs` p99）或写吞吐不足才上**，不凭喜好；计入跨线程复制成本与队列上限。

## 5. 旁路与写者清单（Phase 1 必须消失或明确）

| 旁路 | 现状 | Phase 1 处置 |
| --- | --- | --- |
| `journal-witness.appendWitnessedFrame` | 无生产调用方 | 删除（连同 `journal-witness.ts` 与 `k1b-*` 的格式断言） |
| `confirmAssignmentAppend` | 只服务 witness | 删除 |
| Connector CLI 直接打开 `Store` 写入 | 产品写入口 | 改为经 daemon HTTP/协议写入；不在本轮做（列 Phase 4 硬门），但**不许新增** |
| CLI 相对路径 import `daemon/src/tls/*` | 已有 | Phase 4 收敛 |
| `server.ts` 的 `readEventsAfter` | 已走 Store | 随 §3.3 自动改为 SQL |
| `followup-outcome.ts` 的 `readEventsFromOffset` | 字节偏移 | 改 seq |

## 6. 验收

### 6.1 性能（只宣称可索引的局部热点）

| 场景 | 固定负载 | 门禁 |
| --- | --- | --- |
| 精确 Order 读 | 10 万事件 Thread，早期 Order | 读行/字节为常数 |
| 具名事实 | 同上，8 个查询各一次 | 同上；SQL 计划走索引 |
| 翻页 | 深页（第 1 万页） | 成本由页大小决定 |
| 启动 | 1 万 Thread / 200 open | 只读未导入与 open Order 的事件；报告曲线 |
| 写入 | 同上 | 提交延迟斜率不随 Thread 历史增长 |
| 导出 | 同上 | 滞后以 seq 计，可归零 |

**不宣称**：全系统 100×、模型时间、跨 Host RTT、冷盘首读。

### 6.2 减量账本

逐片记录删掉的是哪套状态/兼容分支/夹具。Phase 1 的预期见 §0，实测写进 roadmap。**不以 LOC 配额删代码。**

### 6.3 可靠性（无人值守合同）

注入：提交前 SIGKILL、提交后导出前 SIGKILL、导出磁盘写失败、迁移中途 SIGKILL、外部追加文件、同尺寸替换、断尾、中段坏行。核对：未受影响范围继续服务、导出滞后可归零、内存与队列回落、健康页能回答"哪些没导入、滞后多少"。

### 6.4 测试减量红线

只有"同输入、同前置事实、同承诺、同失败观察"才可共享断言。保留：TLS 信任隔离、真实 runtime/安装包、跨 Host、崩溃点、取消、exact ID、快照权限、非空运行证明。删测试必须写明替代覆盖。

## 7. 风险

| 风险 | 处置 |
| --- | --- |
| 删除扫描回退后，坏文件 Thread 不可读 | §3.4 按需导入 + 断尾补分隔符 + 中段跳过并可见；隔离 home 用真实损坏文件演练 |
| **导入会把"文件是权威"倒转成"库是权威"** | 导入后文件不再被读，外部对文件的追加会被忽略。缓解：导入时记录文件签名（`journal_export.imported_signature`），每次读前 `statSync` 比对，签名变了就重新按 `event_id` 增量导入尾部（只读新增字节），并计 `externalAppends` 健康计数。这是保留旧运维习惯的最低成本方式，且不把字节偏移当语义。 |
| 抽取列与 json 不一致 | `eventColumns` 是唯一来源，插入时从同一对象取；等价测试比对 SQL 答案与 json 解析结果 |
| 删除 `pending_events` 改变缺证入站语义 | **已从 Phase 1 移除**；`pending_events` 保留到 Phase 2 游标复制，那时"证据先于事件到达"由构造不可能发生 |
| 导出落后导致运维脚本看到旧文件 | 健康页 `exportLagSeq`；启动与定时补齐；文档写明"以 API 为准" |
| 一次改动过大无法二分 | 7 个切片各一笔 commit，每片全量测试绿 |

## 8. 明确不做

- 不改协议、TLS 信任、授权规则、关闭选择语义、用户可见行为。
- 不新建 npm 包（#325 留到 Phase 3 后评估）。
- 不做 Phase 2–5 的实现；不接 C/D 的真实入口。
- 不碰生产 `~/.cafe`（隔离 home 演练；生产迁移与切换单独确认）。
- 不承诺全仓减半；按退场台账记实测。
## 9. 独立评审记录（2026-12-07）

评审者：独立子代理（ecc:architect），评审对象是本文件初稿，逐条对码核实。结论：**方向成立，但初稿不足以按原样实施；三处承重判断是错的。** 处理结果如下。

| 评审发现 | 严重度 | 处理 |
| --- | --- | --- |
| 删除 `pending_events`/`replayAssignmentEvents` 的依据是误诊：它承接的是**跨 Host 因果乱序**（`order.routed` 早于 `order.created`、`order.replied` 早于 `order.delivered`），本地事务无法替代 | CRITICAL | 初稿已改：两者保留到 Phase 2 游标复制。旧扫描路径删除**不**影响它们——它们暂存的是"证据未到"，不是"行未写"。七项门禁见下。 |
| "读时按需导入"把首读/启动重新变成 `O(文件)`，与性能表矛盾 | CRITICAL | 已改为分页导入（每访问 2 MiB 上限、整行边界续读）；稳态启动只付 `stat`。首读代价如实写入 §3.4，不再声称"与历史无关"。 |
| 导入/导出水位混用：每次启动全量重导，且失败导出可能被永久标记完成 | CRITICAL | 已分开：`imported_signature`/`import_offset` 只由导入推进，`export_seq` 只由导出推进；导出的 `export_seq` 只到文件实际含有的最大 seq。 |
| `getOrderAssignment` 不是纯列查询：replacement 携带的 assignments 是多值 | IMPORTANT | 新增 `event_assignments(event_id, thread_id, assignment_id, order_id, body_hash)` 子表，append 与 import 都写。 |
| `final` 列不足以支撑 `finalReply`/`resultMarkers`；`LIMIT 64` 会丢早期 final | IMPORTANT | 新增 `final_answer` 列，取 `orderReplyView(...)?.final === true` 本身；两个查询各一行，无上限走查。 |
| `readEventsSince` 的 SQL 若写成 `at >= ?` 会丢时钟偏移下的事件 | IMPORTANT | 已写为 `MAX(seq) WHERE at < since` 之后的后缀；冻结答案表含该场景。 |
| Order 读缺 `thread_id` 作用域（旧扫描天然限于一个文件） | IMPORTANT | 三个方法都加 `thread_id = ?`。 |
| Connector CLI 在 daemon 运行时另开 `Store` 写，且无 `busy_timeout` | IMPORTANT | 已加 `PRAGMA busy_timeout = 5000`；直连写入口仍按 Phase 4 收敛。 |
| 重复 id 冲突时"导入到冲突前"会丢掉后续合法事件 | IMPORTANT | 已改为只跳过冲突行并继续；行为与旧读一致。 |
| `imported` 内存集合让外部追加在进程内不可见 | MINOR–IMPORTANT | 已改为每次访问比对签名；文件变化即重导。 |
| `deleteThreads` 不删 `journal_export`，重建的 Thread 永不导出 | MINOR（实测为真 bug） | 已在同一事务内删 `event_assignments`/`journal_export` 并清内存标记；演练含 prune-then-recreate。 |
| 减量估计偏高 2–4 倍 | MINOR | 已改为实测：见 §9.1。 |

### 9.1 Phase 1 实测（Round 85）

| 指标 | 起点 | Phase 1 后 | Δ |
| --- | ---: | ---: | ---: |
| 产品 TS/TSX | 43,493 | **42,625** | −868 |
| 测试行 / 文件 | 37,059 / 294 | **35,767 / 289** | −1,292 / −5 |
| `store.ts` | 2,503 | **2,226** | −277 |
| `daemon.ts` | 8,997 | **9,008** | +11 |

删除面：`journal-index.ts` 338 + `order-projection.ts` 129 + 投影方法块 ~330 + 旧扫描读路径 ~260 + witness/pending 的写入面 ~90 + 被删测试 5 文件 ~1,300。新增面：`event-columns.ts` 137 + `journal-import.ts` 140 + `SqlOrderFacts` ~120 + 导出器/分页导入 ~180。

**比初稿的估计小得多。** 初稿写"产品 2,300–2,800、测试 4,000–5,500"是把"这一轮以后可能删的"算进了这一轮。真实的可删面就是上面这些；剩余减量在 Phase 3（`daemon.ts` 的 shadow tracking）和 Phase 4（客户端收敛），不在存储层。

### 9.2 评审后仍缺的门（留给下一轮，已记入 handoff）

1. **乱序 relay 的正向重放**：`tls-bootstrap`、`host-assignment-relay`、`followup-recovery` 三处场景在 `pending_events` 仍在时全绿；Phase 2 删除它之前必须把这些场景改成游标复制的正向用例。
2. **导出失败 + 外部追加 + 重启**的组合：不得双重导出、不得漏导出、不得冗余全量重导。
3. **两个 Store 句柄 / Connector CLI 并发**：`busy_timeout` 已有，超时语义与重试未测。
4. **坏行是 `order.created` 的 Thread**：现在会被跳过后成为无 creation 的孤儿。需要标记为隔离并拒绝当权威服务，而不是只报 `skipped[]`。
5. **`readMatchingEvents` 仍是全 Thread 解码**（`history()` 的谓词），需要调用方传类型收窄 + 有界读门禁。
