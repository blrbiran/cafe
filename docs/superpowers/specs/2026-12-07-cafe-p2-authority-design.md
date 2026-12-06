# Cafe P2：SQLite 事件权威与有界启动（Round 84 总纲）

日期：2026-12-07。状态：待独立评审。
前篇：[v3 总纲](2026-12-06-cafe-architecture-master-plan-v3-design.md)、[路线图](../../specs/2026-12-04-cafe-architecture-roadmap.md)、[#321 存储切片](../../specs/2026-12-04-order-storage-slice.md)。

## 0. 这一轮为什么做 P2

Round 83 把投影做成了派生读模型（P0），并实测：早期事实精确读在 100k 事件 Thread 上从 199 ms 降到 0.25 ms。但读路径仍有 31 处在 `daemon.ts` 里直接读 JSONL，写入仍以 JSONL 为权威，启动仍会全量重扫。P0 的收益只在"具名最后一条事实"上兑现；其余读、启动和崩溃语义还停在旧地基。

用户 2026-12-07 拍板：
1. **目标形态：单租户产品化，预留多租户接缝。** 不做租户隔离与配额，但存储与授权边界要留得下以后加。
2. **下一里程碑：先冲 P2 权威切换。**
3. 接受 v3 §6.2 的诚实上限：可替代/删除的实测表面约产品 2–3 千行、测试 6–8 千行；**不按配额删代码**，50% 是方向不是验收线。

P2 的定义不变：**SQLite 是事件权威，JSONL 降为异步审计导出**。这一轮完成代码、迁移、隔离演练和健康指标；**生产 home 的权威切换仍需单独确认**（见 §7）。

## 1. 现状实测（2026-12-07，现查，不抄文档）

| 项目 | 实测 |
|---|---:|
| 产品 TS/TSX（不含测试） | 43,206 行 |
| 测试 | 290 文件 / 36,714 行（`wc -l` 口径） |
| `daemon.ts` | 8,993 行 / **353** 方法（`^  (private\|static\|async\|get\|set )*name(` 口径）；`createOrderInner` 350、`bindAgentMethods` 298、`onChildDaemon` 180、`recover` 153 |
| `daemon.ts` 直接读 journal | 31 处：`readOrderEvents` 13、`readEvents` 5、`findEventById` 5、`readEventsSince` 2、`getOrderAssignment` 2、其余各 1 |
| `daemon.ts` 经 `this.facts.*` 的具名查询 | **17 处**，当前由 `ScanOrderFacts`/`ProjectionOrderFacts` 承接；其中五个方法无条件扫描（§3.5） |
| `daemon.ts` 外读 journal | `server.ts` 1（SSE `readEventsAfter`）、`followup-outcome.ts` 1（`readEventsFromOffset`）、`order-facts.ts` 2（扫描实现） |
| `store.ts` 旧 journal 读方法体 | ~257 行；`journal-index.ts` 338 行 |
| 绑定旧存储表面的测试 | 谓词 `readOrderEvents\|readEventsPage\|readEventsFromOffset\|JournalIndex\|backfill*` ≈ **20 文件 / 3,141 行**；更宽的 `.jsonl\|appendEvent\|orderFacts` 口径 47 文件。**减量账本用哪个口径必须写明。** |
| 启动扫描（**修正后的准确口径**） | 两个 backfill 是**一次性迁移**，各自有完成标记，稳态启动不会再扫（本机现查：`search_backfilled` 60/60、`needingIndex` 0、`participantsBackfill=done`）。真正的稳态成本是 `recover()` 对 **open** Thread 在冷索引下逐个整文件读，以及 follow-up 投影首次通过 |
| 生产库现状（本机） | `~/.cafe/cafe.db` 1.1 MB；60 threads / 55 agent_events / 520 事件 / open 0；`order_facts` 0 行、`thread_journal` 0 行（本轮前未产生投影） |

两条现有事实决定了设计边界：

- **`ProjectionOrderFacts` 已在生产路径**（`store.orderFacts` → `ProjectionOrderFacts`），扫描只作 fallback。P2 不需要重做 P0。
- **`journal-witness.appendWitnessedFrame` 仍无生产调用方**（`grep` 只命中自身、测试与 `tests/fixtures/k1b-*`）。C/D 接线前必须先并入折子或禁用投影（v3 §2.1 前置门不变）。

## 2. 目标结构

```
server.ts / index.ts                 组合根与传输
      │
application/  (本轮仍留在 daemon.ts，按切片迁出)
      │
domain/  thread-state, order-result, settlement, assignment-evidence
      │
Store ─┬─ events (SQLite 权威，本轮新增)
      ├─ order_facts / order_deliveries / subthread_closed / thread_journal (派生)
      ├─ order_assignments (唯一键，冲突检查)
      └─ journal export (JSONL，异步审计)
```

**单一所有者**：`Store` 仍是唯一存储门。P2 后 `daemon.ts` 的 31 处读不需要改签名，`Store` 把 `file` 解析为 `threadId` 后走索引；不为每条读再开新接口。

**多租户接缝**（用户选择）：本轮**不加** `tenant_id` 列，不做假隔离。接缝是三条可验证的约束：
1. 所有业务数据都在 `Store(home)` 之下，`home` 是隔离单位；一个租户一套 home 是合法的（也是现在唯一实现的）多租户形态。
2. 任何直接打开 SQLite / JSONL 的旁路必须消失（§5 的退役清单），否则以后加 `tenant_id` 会漏。
3. `events` / `order_*` 的主键设计不假定全局唯一之外的身份；`event_id` 已由协议保证唯一，加租户时只需加列与复合索引，不重建语义。

## 3. 权威模型与写入顺序

### 3.1 新表

```sql
CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  seq INTEGER NOT NULL,              -- 每 Thread 单调，事务内 SELECT MAX+1
  at INTEGER NOT NULL,
  host TEXT NOT NULL,
  event_host_id TEXT,
  json TEXT NOT NULL,                -- 原文，import 时逐字节保留
  UNIQUE(thread_id, seq)
);
CREATE INDEX IF NOT EXISTS events_thread_seq ON events(thread_id, seq);
CREATE INDEX IF NOT EXISTS events_order_seq ON events(order_id, seq);
CREATE INDEX IF NOT EXISTS events_at ON events(at);

-- thread_journal 增列：谁写的这个 Thread 的事件。
-- 本轮 JSONL 与 SQLite 同步双写，因此没有"导出水位"列；异步导出是后续阶段的事。
ALTER TABLE thread_journal ADD COLUMN authority TEXT NOT NULL DEFAULT 'jsonl';
```

`authority` 是**读写分界**，不是模式开关：
- `jsonl`：旧 Thread，或迁移未完成的 Thread。读走文件扫描（与今天一致），写仍写文件。
- `sqlite`：迁移完成或由 SQLite 路径创建的 Thread。读走 `events` 索引；**该 Thread 的"没有这条"是权威答案**，不回落扫描。
- 未知 Thread（没有 `thread_journal` 行但文件存在）：按 `jsonl` 处理。

这条规则保证两件事：旧库/测试夹具零迁移可读；新写的 Thread 不会因为一次投影失败就悄悄退回扫描而仍被当成权威。

### 3.2 写入（`Store.appendEvent`）

**本轮的关键设计决定（评审后收窄）：JSONL 保持同步双写，SQLite 接管读权威。** 上一版让 JSONL 导出变成"best-effort、可滞后"，评审证明这会破坏以 `journalSize` 为字节偏移的两处消费者（§3.4）以及 `ProjectionOrderFacts` 的文件签名判据。与其同时改导出、偏移消费者和 OrderFacts 三处，本轮采用更强的构造性保证：

```
appendEvent(file, env)   authority='jsonl'（默认）：与今天逐字节相同
appendEvent(file, env)   authority='sqlite'：
  1. 文件追加（今天同一段代码；失败照常 throw，语义不变）
  2. 事务：
       conflict 检查（order_assignments 唯一键，不变）
       INSERT INTO events(event_id, …, seq, json)   -- event_id 冲突且 json 相同 → no-op；不同 → 标记冲突
       UPSERT thread_journal(authority='sqlite', appended_bytes=size)
     COMMIT
  3. 若第 2 步失败：记日志并把该 Thread 的 authority 降回 'jsonl'（删 thread_journal 行的 authority 断言），
     让读回退到文件——**不 throw**，保持"journal 是权威"的既有故障语义
```

因此**导出永不滞后**：文件与 SQLite 在同一次 `appendEvent` 返回前都写好。`journalSize` 的字节语义保持正确，replacement append 与 follow-up `bytesBefore` **无需改动**。这是本轮把风险压到最低的选择；真正的异步导出（文件写移出提交路径）留到后续，且必须先完成 §3.4 的 seq 迁移。

崩溃窗口：文件已写、SQLite 未提交 → 重启时 `reconcileEventsTail(threadId)` 从文件把缺失的尾部按 `event_id` 幂等补进 `events`（见 §4）。反方向（SQLite 已提交、文件未写）在本设计下不会发生，因为文件先写。

### 3.3 读取（`Store` 内部解析）

`file` 参数一律先解析为 `threadId`：`basename(file, ".jsonl")`。解析规则：
1. `thread_journal` 有行且 `authority='sqlite'` → 走 SQL。
2. 否则 → 走现有文件扫描/索引（行为不变）。

逐个方法的 SQL 等价（同一返回形状，不改调用点）：

| 方法 | SQLite 实现 |
| --- | --- |
| `readEvents(file)` | `SELECT json FROM events WHERE thread_id=? ORDER BY seq` |
| `readOrderEvents(file, orderId)` | `WHERE (order_id=? OR (json 里 previousOrderId=?)) ORDER BY seq`，再按"最后一条 creation 起"截窗（与今天同规则） |
| `readOrderClose(file, orderId)` | 该 Order 的 `order.closed`，**加上**任何 `order.replaced{previousOrderId=orderId}`（`orderCloseView` 会把它合成为 `cancelled` 关闭，`event-preparation.ts:4-9`）；取 seq 最大者 |
| `readOrderResultMarkers(file, orderId)` | 由新到旧遍历该 Order 的行，**两个标记都见到才停**（report 存在 + 最后 final 的 `at`）；只见到一个也要继续，否则会丢另一个（`store.ts:1184-1193`） |
| `findEventById(file, eventId)` | 主键查 `events`，校验 `thread_id` 一致 |
| `readEventsPage(file, limit, before)` | 默认**隐藏心跳**并计 `hiddenHeartbeats`；`hasMore` 的真实规则是「在已保留 limit 条之后仍存在一条可保留事件」；`before` 按 eventId 解析为 seq |
| `readEventsSince(file, at)` | `WHERE thread_id=? AND at >= ? ORDER BY seq` |
| `readEventsAfter(file, eventId, max)` | 先取锚点 seq；`seq > anchor LIMIT max+1`：拿到 `max+1` 条说明游标后的事件超过上限，必须返回 `found:false`（调用方据此发 `gap`，不能静默返回半页） |
| `readMatchingEvents` | 谓词是任意 JS 函数，**不能下推 SQL**；sqlite 线程也是按 Order/类型缩小候选后在内存过滤，并计入 `readBytes`；它的成本门禁单列（不复用"常数读"门） |
| `readEventsFromOffset` | 本轮**不改**：文件仍是同步双写，字节偏移有效；sqlite 线程保留文件路径。后续异步导出时再加 `readEventsFromSeq` |
| `getOrderAssignment` | `order_assignments` 唯一键取候选，再回读该 `event_id` 的 `json` 复核；**歧义判定**仍要在同 assignmentId 的全部出现上做（不能只查唯一键就下结论），复用现有 `findAssignment` 规则 |
| `journalSize` | 不变（文件同步双写，大小恒等于逻辑长度） |

**扫描保留为 fallback**，但只在 `authority != 'sqlite'` 或 SQL 抛错时使用；每次 fallback 计一个 `fallbackScans` 健康计数。禁止"SQL 查不到就回落"——那会把权威否定变成扫描。

### 3.5 `OrderFacts` 在 sqlite 线程上的行为（复查后的修正）

今天的 `ProjectionOrderFacts` 用 `fileSignature(statSync(file))` 判 live、按**字节偏移**回读 JSONL（`order-facts.ts:178-196`），而 `deliveryEvidence`/`clarificationAnswer`/`clarificationQuestion`/`reportExists`/`overridden` 五个方法**无条件扫描**（`order-facts.ts:238-258`）。

因为本轮 JSONL 保持**同步双写**（§3.2），文件签名与字节偏移始终有效，所以 `ProjectionOrderFacts` 在 sqlite 线程上读到的就是刚写下的同一行，不会过期。本轮**不重写**它的 live 判据，只把五个无条件扫描的方法在 `authority='sqlite'` 时改走 `events`（按 `order_id`/`thread_id` 过滤），使它们不再 O(文件) 也不依赖索引缓存。

- `authority='sqlite'`：具名查询与证据读都从 `events` 回答。
- `authority='jsonl'`（默认）：行为完全不变，是全部现有测试的控制臂。
- "导出滞后、文件不可信"是后续**异步导出**阶段的问题；到那时才把 live 判据整体改为 `authority` 驱动。本 spec 不为尚未发生的风险提前实现。

## 4. 启动有界化（S6，复查后收窄）

**先纠正上一版的过度声明。** 本机现查：`search_backfilled` 60/60、`needingIndex` 0、`participantsBackfill=done`、open 0——两个 backfill 都是**一次性迁移**，各有完成标记，稳态启动并不重扫。所以"启动全量扫"不是每台机器每次启动都发生；真正需要改的是三处：

| 工作 | 今天 | 目标 |
| --- | --- | --- |
| `recover()` | 逐个 **open** Thread 调 `readOrderEvents(file, orderId)`；冷索引时整文件读 | **逻辑完全不改**，只让 `readOrderEvents` 在 `authority='sqlite'` 时按 `order_id` 走 `events`。成本从「按 Thread 字节」变成「按该 Order 的事件数」。**不得缩窄它派生的事实窗口**（见下） |
| 搜索索引 | 迁移后按 `search_backfilled_threads` 跳过 | 保持一次性；补 `indexed_seq` 水位，使迁移中途中断也能续跑而非重扫 |
| 参与者索引 | 迁移后 `participantsBackfill=done` 跳过 | 保持一次性；`putThread` 已刷新，无稳态成本 |

**`recover()` 必须读到的事实（复查指出的 CRITICAL）：** `order.routed`（缺了会发 `order.failed "restarted before routing finished"`）、`order.delivered/acked/declined/failed`（重建 `targets`）、`acked/heartbeat/replied`（`lastProgressAt`）、`order.replied{awaitingOwner}` 与 `order.final-accepted`（outcome）。因此**不缩窗口**：`readOrderEvents(file, orderId)` 的语义原样保留，只是 sqlite 线程从 `events` 表按 `order_id` 取。这是本切片唯一允许的"提速"，且由同一夹具对照。

验收（确定性，不用时钟）：1 万 Thread 的隔离 home 中，启动时 `readOrderEvents` 的读取量只与该 Thread **open Order 的事件数**成正比，与该 Thread 历史总量无关；用 `readLines`/`readBytes` 计数证明。

## 5. 退役清单（S7）

| 对象 | 处置 | 前置条件 |
| --- | --- | --- |
| `commitPendingEvents`（`store.ts:1004`） | **删**，连同 `tests/store-event-auth.test.ts` 的专用断言 | 产品无调用方（实测只有测试）；`replayAssignmentEvents` 已承接真实入站补证 |
| `backfillSearchIndex` / `backfillThreadParticipants` | **删**，改为 `index.ts` 的迁移入口 + 增量 | §4 的等价测试通过 |
| `journal-index.ts` 的 `JournalIndex` 类 | **P2 后删**，仅保留 `fileSignature`（移到 `store.ts` 或小模块） | `events` 接管 `findEventById`/`getOrderAssignment`/`readOrderEvents`；`fileSignature` 仍被 `thread_journal` 失效判据使用 |
| `journal-witness.ts` | **不删**，等 C/D 决定；若 C/D 取消 witness 写入，再整块退役 | C/D 规格 §9–§10 过门 |
| `confirmAssignmentAppend` / `pending_events` / `noLock` | **不删**（`noLock` 现已无引用，可随 S7 一并删） | C/D 接线完成；`pending_events` 仍是缺证暂存的唯一表 |
| `store.ts` 的 `scanBackward`/`readEvents`/`readEventsTail`… | **保留为 fallback**，不删 | 旧 Thread 与迁移失败仍需要 |

**测试减量**：26 个绑定旧表面的文件里，只删"随机制退役而失去意义的格式断言"；每个删除项在 commit body 写明替代覆盖。保留：同 ID 恢复、隔离范围、心跳可见性、搜索/参与者结果、精确关闭选择、崩溃点。

## 6. C/D 与事务（S8）

P2 之后，C 的"入队顺序"与 D 的"幂等键"可以在**同一个 SQLite 事务**里提交。但边界不变（v3 §1c）：
- **能替代**：B 的三态见证、D 的 reserved/committed、C 的"journal 之后入队"顺序。
- **不能替代**：C 的跨进程投递（发送→socket→接收方应用）、跨传输的 principal 身份、runtime 恰好一次。

本轮 S8 只做**隔离夹具**：`outbox(assignment_id PK, state, payload, attempts, next_at)` 与 `ingress(request_key PK, principal, fingerprint, state, response_ref)` 两张表，在同一事务里与 `events` 提交；真实入口接线仍按 C/D 各自门禁。验收：现有 C/D 负对照全部翻转；真实入口断言单独列出，不冒充已过门。

## 7. 迁移、切换与回退

### 7.1 迁移（隔离 home，先演练）

1. 停写：取得 `daemon-lease.db` 的写者租约（复用 `writer-lease.ts`）；拿不到就拒绝启动迁移。
2. 逐 Thread 读 `sessions/**/*.jsonl`，严格解析：坏行、断尾、重复 `event_id`、字段冲突都**阻断该 Thread**并报告 `file:line:byte`，不静默跳过。
3. 成功一个 Thread：写 `events`（`seq` 按文件行序）+ 投影 + `thread_journal.authority='sqlite'`；失败：保持 `jsonl`，下次续跑。
4. 迁移可重入：已 `sqlite` 的 Thread 不再扫文件；`kv['eventsMigration']` 记进度。
5. 迁移**不**改写、不删除 JSONL。

**坏 Thread 的修复路径（复查新增）。** 生产 `readEvents` 一直容忍坏行/断尾（`store.ts:836-847`、`scanBackward`、`readEventsFromOffset`），而 `appendEvent` 还刻意保留断尾再补分隔符（`store.ts:798`）。若严格导入只是"阻断"，崩溃损坏的 Thread 会永久停在 `jsonl`，与 T1 门"旧库开新码无手工步骤"矛盾。因此迁移提供明确的两种处置，且都要留证据：
- `--repair-tail`：仅当坏字节在**文件尾**（断尾）时，把断尾隔离到 `<file>.torn` 备份后按完整行导入；不修改原文件内容（复制到隔离 home 时才裁剪）。
- 其余坏行（中段畸形、重复 ID）：阻断并列入 `migration.failed[]`，由人决定；普通启动不自动修复、不静默忽略。健康页显示失败数与前 N 条。

### 7.2 切换（生产 home，需单独确认）

- 配置 `store.authority: sqlite`（新增键，默认 `jsonl`）。默认值保证普通启动不改变任何现有行为。
- 切换步骤：停 daemon → 备份 `cafe.db` 与 `sessions/` → 以 `store.authority: sqlite` 启动（触发迁移）→ 校验 `events` 行数与 JSONL 行数、抽样 ID → 开服务。
- **回退的真实语义（复查修正）。** 上一版一边说"切回 jsonl 即可"、一边说"不承诺无损回退"，这是矛盾的。准确表述：切回 `jsonl` 后，已经以 sqlite 写出的、尚未导出到 JSONL 的事件**不可见**。所以要么（a）切换期间导出保持同步（本轮实现：导出在提交后的同一次调用里尽量完成，失败才滞后，健康页可见滞后），要么（b）回退前先跑 `cafe events export --all` 把 `events` 全部补写进 JSONL 并校验。回退脚本必须包含这一步；不做"裸切回"。
- 切换后新写入只在新权威，**不承诺无损回退**——与 #321 一致；上述 (b) 是把"能回退"做成一个显式步骤，而不是默认能力。

### 7.3 本轮不做的

- 不在生产 home 执行迁移或切换（留给用户确认的单独动作）。
- 不改协议、TLS、授权、关闭选择语义。
- 不删 `journal-index` 直到 `events` 等价测试与迁移演练都过（见 §5）。

## 8. 切片与放行条件

| # | 切片 | 交付 | 硬门 |
| --- | --- | --- | --- |
| **T1** | `events` 表 + sqlite 写入 | §3.1 schema（含 `authority`、`exported_seq`）；`appendEvent` 事务；`journalSize` 两个消费者改按 `seq`（§3.4） | 同 ID 幂等/冲突、提交前/后 SIGKILL、导出失败后续跑各有用例；默认 `authority='jsonl'` 时全量测试与今天一致 |
| **T2** | 读路径切 SQLite + OrderFacts | §3.3 全表 + §3.5；扫描保留为 `jsonl` 线程的路径 | 每个方法与旧扫描同夹具等价（`at:0`、畸形中间行、断尾、替换链、心跳隐藏、`found:false` 超限、同尺寸替换）；sqlite 命中时 `readBytes` 为常数；`ProjectionOrderFacts` 在 sqlite 线程不看文件 |
| **T3** | 启动有界化（S6） | §4：`readOrderEvents` 走 `events`，`recover()` 逻辑不变；搜索/参与者补 `seq` 水位 | 1 万 Thread 隔离 home：启动读取量只与 open Order 事件数成正比；`recover()` 恢复结果与 `jsonl` 臂逐项一致（routed/targets/lastProgressAt/final-accepted 全在） |
| **T4** | 退役（S7） | 删 `commitPendingEvents`、`noLock`；`journal-index` 的 `JournalIndex` 类在 T2 证明后可删，保留 `fileSignature` | 产品无引用；全量测试绿；`typecheck` 绿；每个删除项写明替代覆盖 |
| **T5** | 迁移（严格导入） | `events-migration.ts` + 隔离 home 运行器 | 干净 Thread 迁移；坏行/断尾/重复 ID 阻断该 Thread 并留 `jsonl`，报告 `file:line:byte`；SIGKILL 续跑不重复；**坏 Thread 有修复路径**（见 §7.1，不能永久卡住） |
| **T6** | 健康指标 + 隔离演练 | `/api/health.metrics` 新字段；#321 验收矩阵在隔离 home | 生产 home 未动；导出滞后可观测；切换回退的语义如实写明 |

依赖：T1 → T2 → T3 → T4；T1 → T5 → T6。T4 的部分（`commitPendingEvents`）可与 T2 并行。

**顺序为何这样定（回应复查）：** 上一版把 T1（启动）排在 events 表之前，但 `authority` 列、`exported_seq` 和迁移游标都由 events 表产生，启动切片在结构上和验收证据上都依赖它。故改为 **events 表先行**。

## 9. 验收：性能、减量、可靠性

### 9.1 性能（只宣称可索引的局部热点）

| 场景 | 固定负载 | 门禁 |
| --- | --- | --- |
| 精确 Order 读 | 10 万事件 Thread，早期 Order | 读行/字节为常数，不随事件数增长 |
| 启动恢复 | 1 万 Thread / 200 open | 启动读字节与"本次新增事件"成正比 |
| 写入 | 同上 | 提交延迟斜率不随 Thread 历史增长（报告，不设 CI 时间） |
| 翻页 | 深页 | 成本由页大小决定，与页位置无关 |

**不宣称**：全系统 100×、模型时间、跨 Host RTT、冷盘首读。所有结果注明 Node/SQLite 版本、机器、缓存冷热、样本数；样本不足时明说不足。

### 9.2 减量账本

逐片记录：删掉哪套状态/兼容分支/夹具，替代覆盖在哪里。预期（**上限估计，不是承诺**）：
- 产品：`commitPendingEvents` ~25、`backfillSearchIndex`/`backfillThreadParticipants` ~30、`JournalIndex` ~250（T4 后）、`scanBackward` 分支 ~60。合计 ~350–400。
- 测试：`store-event-auth` 的旧断言、`journal-index` 格式测试、两个 backfill 测试的迁移等价替代之后可减 ~1,000–1,500 行。

### 9.3 可靠性（无人值守合同）

注入四类故障，核对"未受影响范围继续服务、积压归零、内存与队列回落"：
1. 提交前 SIGKILL：重启后事件不存在，投影无幽灵行。
2. 提交后、导出前 SIGKILL：重启后事件在 SQLite，导出器补齐 JSONL，`exported_bytes` 前进。
3. 导出磁盘写失败：提交仍成功，健康页显示导出滞后字节与最老未导出 `seq`。
4. 迁移中途 SIGKILL：已迁移 Thread 保持 `sqlite`，未迁移保持 `jsonl`，续跑不重复。

### 9.4 健康指标

`/api/health.metrics` 新增（不冒充 p99）：
- `authority`: `jsonl | sqlite` 及各自 Thread 数。
- `exportLagBytes` / `exportLagSeq`: 最老未导出的字节与序号。
- `fallbackScans`: 本次进程内 SQL 读回退扫描次数。
- `migration`: 已迁移/总数/失败 Thread 列表（前 N 条）。

## 10. 风险

| 风险 | 处置 |
| --- | --- |
| 读语义与扫描不等价 | T2 用同一夹具跑两臂（扫描 vs SQL），逐方法对照；任一不一致回退该方法的 SQL 实现。特别覆盖：心跳隐藏+`hasMore`、`found:false` 超限、`readOrderResultMarkers` 两标记、`readOrderClose` 的 replaced 合成、`getOrderAssignment` 歧义 |
| 测试夹具直接写 JSONL，读却走 SQLite | `authority` 默认 `jsonl`；只有 `authority='sqlite'` 的 Thread 走 SQL，夹具零改动 |
| 导出滞后 | 导出水位用 `seq`（`exported_seq`），不用字节；`journalSize` 的两个字节消费者改 seq（§3.4）。健康页显示 `exportLagSeq` |
| 迁移把坏 Thread 迁成"空"或永久卡住 | 严格导入 + 断尾隔离修复路径 + `migration.failed[]` 可视（§7.1） |
| `deleteThreads`/prune 漏删 `events` | T1 的 `deleteThreads` 同一事务删 `events`；用例：prune 后 `events` 无残留、重建不复活 |
| 多进程并发 `BEGIN IMMEDIATE`/`MAX(seq)+1` | 写者租约保证单写者；`seq` 分配在事务内；用例覆盖两个 Store 句柄交替写 |
| 事务变慢 | 一次事务是常数成本；报告斜率，不设 CI 时间；若实测变慢，回退到"先文件后 SQLite + 有界补写"（设计留口） |
| 生产切换不可逆 | 只支持向前修复；切换前停写+备份+对账，独立确认；回退必须走 `events export --all`（§7.2） |

## 11. 明确不做

- 不改协议、TLS 信任、授权规则、关闭选择语义。
- 不新建 npm 包。
- 不删 witness/pending；`JournalIndex` 类只在 T2 证明后删，`fileSignature` 保留。
- 不在生产 home 迁移或切换。
- 不承诺全仓减半；按退场台账记实测。
- 不把 `readMatchingEvents` 的任意谓词强行下推 SQL（它是唯一无法索引化的读）。

## 12. 独立评审记录（2026-12-07）

评审者：独立子代理（ecc:architect），针对本 spec 初稿逐条对码核实。结论：**方向成立，但初稿有三处 CRITICAL、六处 IMPORTANT，必须先修订再写 plan。** 已全部并入上文：

| 评审发现 | 严重度 | 处理 |
| --- | --- | --- |
| `ProjectionOrderFacts` 用文件签名判 live、按字节偏移读 JSONL；`deliveryEvidence` 等五方法无条件扫描。导出滞后会回退扫描并给出过期答案，`deliveryEvidence` 会把合法入站判成缺证 | CRITICAL | 新增 §3.5：sqlite 线程不看文件，按 `event_id`/`order_id` 读 `events` |
| `recover()` 的窗口被写窄；它还需要 `order.routed`、delivered/acked/declined/failed、`final-accepted` | CRITICAL | §4 改为"不缩窗口，只换数据源" |
| `journalSize` 被当字节偏移用（replacement、follow-up `bytesBefore`），导出滞后会错 | CRITICAL | 新增 §3.4：导出水位改 `seq`，两消费者同步改 seq |
| `readEventsPage`/`readEventsAfter`/`readOrderResultMarkers`/`readMatchingEvents`/`readEventsFromOffset`/`getOrderAssignment`/`readOrderClose` 各有丢失语义 | IMPORTANT | §3.3 逐方法写明保留的语义与用例 |
| T1（启动）排在 events 表之前不成立：`authority`/`exported_seq`/游标都依赖它 | IMPORTANT | §8 调序为 events 表先行 |
| 严格导入会永久卡住崩溃损坏的 Thread，与"无手工步骤"矛盾 | IMPORTANT | §7.1 增加断尾隔离修复与 `migration.failed[]` |
| `deleteThreads`/prune 未删 `events`；多进程 `MAX(seq)+1`；回退语义自相矛盾 | IMPORTANT | §10/§7.2 补门 |
| 测试减量台账口径不可复现（26/4,017） | MINOR–IMPORTANT | §1 给出谓词与两种口径 |
| 方法数 368 实为 353；测试行 36,612 实为 36,714 | MINOR | §1 已更正 |
| 两个 startup backfill 被当成"每次启动全量扫" | IMPORTANT | §4 改为"一次性迁移，稳态有界"，并给出本机现查证据 |