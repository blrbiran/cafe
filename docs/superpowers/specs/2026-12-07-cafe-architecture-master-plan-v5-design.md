# Cafe 架构演进总纲 v5（Round 86）

日期：2026-12-07。状态：设计稿（待独立评审）。
前篇：[v4 总纲](2026-12-07-cafe-architecture-master-plan-v4-design.md)（Phase 1 单一存储权威已实现）、[handoff §5](../../handoff/handoff.md#5-waiting-on-the-user-start-the-next-session-here)、[路线图](../../specs/2026-12-04-cafe-architecture-roadmap.md)。

## 0. 这一轮要解决什么

Phase 1 删掉的是"一条事实有四个存储所有者"。剩下的是同一类问题在别的层面上的三次复制：

| 层 | 同一件事的几份实现 | 规模 |
| --- | --- | --- |
| 跨 Host 复制 | 逐事件 push + `threadBackfill` 时间窗补齐 + `pending_events` 暂存 + witness 三态 | `daemon.ts` ~470 行 + 3 个测试场景 |
| Order 状态机 | 实时 `track()` + 重放 `updateMeta()` + 恢复 `recover()` | 67 + 41 + 152 行，三份 switch |
| 客户端 | 等待/取消/重试/附件/结果渲染在 CLI、MCP、Pi、Connector、Web 各一份 | 5 套，仅分帧已共享 |

以及一个**实测缺陷**（本轮新测，不是设计推测）：

```
appendEvent 中位延迟，单 Thread，500 字节事件
#0–999      0.54 ms   (0.6 MiB)
#4000–4999  2.13 ms   (3.1 MiB)
#8000–8999  3.72 ms   (5.5 MiB)   ← 随文件长度线性增长
```

原因：每次 append 走 `ensureImported → importOffsetOf → prefixHash(file, import_offset)`，把**整个已导入前缀重读一遍并算 SHA-256**；导出后又算一次 `prefixHash(file, size)`。3.7 MiB 文件上 `prefixHash` 单次 2.1 ms，每次 append 付两次。

这直接违反 v4 总纲 §6.1 自己定的门禁"提交延迟斜率不随 Thread 历史增长"。**所以本轮第一条不是新功能，是先把已宣称的东西做成真的。**

## 1. 用户已拍板（2026-12-07）

1. **顺序：先 Phase 2（跨 Host 复制），再 Phase 3（`OrderCore`）。** 用户在 2026-12-07 拍板。**评审对此提出了一个成立的反对意见**：本地 `seq` 已经给出确定顺序，`reduce` 并不依赖跨 Host 收敛，所以 Phase 3 可以先做；拆分方案见 §8.1。本轮按用户拍板的顺序执行。
2. **目标不变**：单机/小团队长期无人值守；保留全部产品功能；代码减量与性能数量级是方向性指标，不是配额；不按 LOC 删代码。
3. **纪律不变**：spec → 独立评审（陌生构建者视角）→ plan → TDD → 验证 → 提交；生产 `~/.cafe` 迁移与 release 各自单独确认。

## 2. Phase 2 的核心决策：谁给事件排序

这是整轮唯一真正的架构分叉，必须先定。

**问题。** 一条 Thread 的事件来自多个 Host（owner 发 `created`/`assigned`，recipient 发 `delivered`/`replied`）。今天每个 Host 用自己的 ULID 和自己的时钟写事件，所以"同一条 Thread 的全局顺序"并不存在；接收方只能靠"证据在不在"来推断能不能应用这条事件（`missingAssignmentEvidence`，163 行推断）。

**选项 A：owner 定序。** Thread 的 owner Host 给这条 Thread 的每个事件分配 `(thread, seq)`，接收方的事件先发回 owner 再广播。
- 好处：一条 Thread 只有一个序，`pending_events` 从"推断"变成"不可能发生"，可以整表删除；复制退化成"每个 Thread 一个游标"。
- 代价：**owner 离线时，别的 Host 无法为一个事件定序**——也就是 ADR-0004 的"Root 离线走直连"在 owner 也离线时不能写入。这是产品行为倒退。

**选项 B：每 origin 一个序 + 显式因果。** 每个事件带 `(originHost, originSeq)`（发送 Host 自己分配）；每个 Host 对每个 `(thread, origin)` 存一个复制游标；接收方按游标向前拉取，同一 origin 内严格有序。
- 好处：不解 ADR-0004；时间窗补齐、时钟偏移常数、按时间猜窗口全部删除；去重从"读回一段找 id"变成唯一键。
- 代价：不同 origin 之间没有全局序，跨 origin 的因果（recipient 的 `delivered` 依赖 owner 的 `assigned`）仍需一次"证据未到"的处置——但那是**授权检查**，不是排序推断，本来就不该删。

**选定 B。** A 会让一个已有的产品承诺退化，代价大于收益；B 能删掉的是本轮真正的债（时间窗猜测、时钟偏移、重复 id 扫描），而保留的那一处（跨 origin 因果）在 B 下是精确的授权判定，不是模糊推断。

**评审补充（2026-12-07）**：A 的说法过宽。ADR-0004 只要求 **Root** 离线，发起方 Host 仍在线；而"owner"就是发起方，所以 owner 定序在直连场景里通常可行，真正被破坏的是**owner 自己中途下线**这一窄情形。评审还提出一个初稿漏掉的第三选项：**Root 在线时用 hub 定序，Root 离线时用 per-origin 游标**——ADR-0001 本来就让在线时所有 Order 过 Root，Root 是免费的全局定序器。这个混合方案值得在 P2.2 实施前重新评估；它能让 Phase 3 在常规路径上拿到单一全局序。本轮不实现，记录在此。

**因此对 v4 的一处修正。** v4 §4.1 说 Phase 2 落地后 `pending_events` 退役。按 B 的结论，退役的是它的**排序推断部分**（`replayAssignmentEvents` 里"共享 id 就重放"的扫描），保留的是"证据未到先放着"的持久行；后者的触发条件从"我猜它缺什么"变成"游标显示它的前驱还没到"。spec 不再声称整表删除。这是本轮第一处对前稿的自我修正。

## 3. Phase 2 切片

依赖 P2.0 → P2.1 → P2.2 → P2.3 → P2.4。每片一笔 commit，每片全量绿。

### P2.0 写路径回到 O(1)（缺陷修复，先做）

**问题重述。** `ensureImported` 每次访问都算一次前缀哈希；导出后再算一次。两者都是为了回答"文件是不是我们上次留下的样子"。

**修法：让签名自己回答。** `journal_export` 已经存了 `exported_signature`（我们写完这一行之后文件的 `dev:ino:size:mtime:ctime`）。于是：

```
ensureImported(file):
  sig = stat(file)                       // 一次 stat，O(1)
  if sig == journal_export.exported_signature:   // 文件就是我们上次导出的样子
      return                             // 前缀属于我们，无需哈希
  ...原有逻辑（哈希、分页导入）...
```

稳态下每次 append 从"两次全文件 SHA-256"变成"一次 stat（约 0.003 ms）"。外部改动（有人追加、恢复备份、同尺寸重写）签名必然不同，走原路径，检测能力不减。

导出侧同理：`exportEvents` 写完只记新签名，不再 `prefixHash(file, size)`。前缀哈希只在**导入**推进时计算一次（导入本身就是 O(file) 的）。

**门禁。** 10,000 事件单 Thread 的 append 中位延迟在 1k 与 9k 处的比值 < 1.5（今天约 6.9）。测试用确定性断言代替计时：一次稳态 append 对 `readSync` 的调用次数为 0（用计数桩）。

### P2.1 `(origin_host, origin_seq)` 与复制游标

```sql
ALTER TABLE events ADD COLUMN origin_host TEXT;   -- 发送 Host 的 hostId（不是显示名）
ALTER TABLE events ADD COLUMN origin_seq  INTEGER;
-- 位置是每 Thread 每 origin。索引必须带 thread_id：否则每个 Thread 的首事件都自称位置 1。
CREATE UNIQUE INDEX events_thread_origin_seq ON events(thread_id, origin_host, origin_seq)
  WHERE origin_host IS NOT NULL AND origin_seq IS NOT NULL;

-- 每个 Host 对每个 (thread, origin) 拉到了哪里。
CREATE TABLE replication_cursor (
  thread_id   TEXT NOT NULL,
  origin_host TEXT NOT NULL,
  seq         INTEGER NOT NULL,      -- 已应用的最大 origin_seq
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (thread_id, origin_host)
);
```

- `origin_host`/`origin_seq` 由**产生**事件的 Host 分配（`appendEvent` 在同一事务里给自己加一），并**写回 envelope**，随 fan-out 与导出传播；转发不重新分配，已带 pair 的事件保留原值。协议 `ThreadEnvelope` 增加两个可选字段——不让接收方重新编号是这条设计的全部意义。
- 老事件没有这两列：导入时按行补号，`origin_host` 取 `origin_host ?? event_host_id ?? host`。迁移走 `initialize()` 的显式 `ALTER TABLE`（不是 `ensureEventColumns`，后者只管 `EVENT_COLUMN_NAMES`）。
- 唯一键用于**拒绝**同一位置的两个不同事件（抛错），**不是** `INSERT OR IGNORE`。重复投递的去重仍然是 `event_id` 主键，本来就有；用位置键 IGNORE 会静默丢掉一个不同的事件。

**门禁。** 同一事件投递三次，events 行数不变；两个 Host 并发分配不冲突；迁移后的老 Thread 每个 origin 的 origin_seq 从 1 连续；**两个不同 Thread 各在位置 1 不冲突**（评审抓到的索引缺陷，已有回归测试）。

### P2.2 拉取替代时间窗补齐

删除：`threadBackfill` 方法、`markBackfill`、`saveBackfill`、`flushBackfill`、`BACKFILL_SKEW_MS`、`BACKFILL_BATCH`、`kv["backfill"]`、`kv["backfillSince"]`，以及 `direct-links.test.ts` 里对 `backfillSince` 的两处直接操作（改为断言游标）。

新增：`Methods.threadEventsSince(threadId, originHost, seq, limit)` —— 返回 `origin_seq > seq` 的行（按 origin_seq 升序，有界）。
- 发送方：拉取请求到达时，从自己的 `events` 读；不做权限推导（是否可见由既有授权检查决定，不变）。
- 接收方：`pullThread(threadId, originHost)` 循环拉到空为止，每页应用后推进游标。断线、丢 ACK、重启都塌缩成"游标没前进就再拉"。

**评审补充的三个缺口（必须写进实现，否则会静默漏事件）**：

1. **新 origin 发现。** `originsOf(threadId)` 读的是**接收方自己**的 events；一个从未见过 origin C 的 Host 不会有 C 的行，也就永远不拉 C。所以发送方要先告知：`threadEventsSince` 的响应带 `{ events, done, origins: {host, maxSeq}[] }`，接收方据此对新 origin 从 0 拉。或者 Root 在 Thread 快照里带 origins。
2. **在线实时触发。** 现在的两处 `threadBackfill({events:[report]})`（daemon.ts:1622、7694）是**在线即时推送**，不是补齐。删掉 `threadBackfill` 时，这两条必须改走正常的 `threadEvent` 通知（`publishRecordedEvent` 已经会发给 uplink），否则报告会等到下一次重连。
3. **child→Root 方向。** 拉取模型里 Root 是接收方，但它不知道子 Host 手里有哪些 Thread（脏集合 `kv["backfill"]` 在子 Host 上）。必须由子 Host 在重连时先发一个"我有这些 Thread 的新事件"的摘要，Root 再按 origin 拉。

**`origin_seq IS NULL` 的存量行**：`readOriginEventsSince` 只返回有位置的行。P2.1 的导入路径会给每行补位置，所以第一次读（`importThread`）之后就没有 NULL 行；但迁移必须在接线上线前确认一遍（`SELECT COUNT(*) WHERE origin_seq IS NULL` 为 0）。

**为什么这比时间窗正确。** 今天 `flushBackfill` 用"断线开始时间 − 10 分钟时钟偏移"去猜该补哪些事件；时钟偏了、或某条事件 `at` 落后于它的写入时刻，就会漏。游标是精确位置，不漏不重，也不需要偏斜常数。

**门禁。** 三链路（Root→子、子→Root、离线直连）各一个用例：断线 → 写入 → 重连 → 目标是"源端 events 与目标端 events 的 `(origin_host, origin_seq)` 集合相等"，不再断言"根节点最终看到 done"这种间接信号。丢 ACK 的负对照：逐事件 push 的成功响应被抑制后，游标仍能补齐。

### P2.3 `pending_events` 的触发改为游标

`replayAssignmentEvents` 里"`pendingDependentThreads` 按 id 扫所有暂存行"这一段删除，改为：一条暂存行记 `missing: { origin_host, origin_seq }`；某 origin 的游标推进到它之后，再试一次授权检查。

保留 `missingAssignmentEvidence` 本身（它是授权：证明这条事件确实属于某个真实 assignment），只是不再兼任排序。

**评审修正：这不是删除条件。** 来自 origin R 的事件仍可能早于 origin O 的 assignment 到达——两者是独立 origin，换个键不改变这一点。表能真正消失的最小条件是：**每个事件声明它因果依赖的 origin pair，且每个 origin 的游标不越过依赖未应用的事件**。在做到这一点之前，**如实承认 `pending_events` 是永久结构**，撤回"Phase 2 退役它"的说法。

**评审补充：`stagePendingEvent` 不是事务。** 它现在是 `SELECT` → `COUNT` → `INSERT` 三步无 `BEGIN`，有 check-then-insert 的 TOCTOU。P2.3 必须先把它包进 `BEGIN IMMEDIATE`，或者明确写下"单进程串行"这个前提。现在两者都没有。

**门禁。** 现有三处乱序场景（`tls-bootstrap` 的 CA 补齐、`host-assignment-relay` 的 routed-before-created、`followup-recovery` 的 reply-before-delivered）改为正向用例：游标补齐后事件按 origin 序应用，且同一事件不会应用两次。

### P2.4 协议与兼容

`(origin_host, origin_seq)` 是**新增可选字段**，旧 peer 不发也能工作（缺省走今天的路径）。这避免一次 flag day。删除旧 push 形态由 capability 门控：双方都 advertise `ordered-replication-v1` 才走游标；否则退回逐事件 push，但不写回 `backfillSince`（时间窗代码已删，退回路径只做 push，不做补齐——补齐由 HTTP 快照兜底，可接受因为它是旧版的短期共存）。

**门禁。** 一个新 peer + 一个旧 peer 的三 Host 网络仍能完成一次完整问答；新 peer 之间走游标（健康计数证明）。

## 4. Phase 3–5（本轮不实现，给出评审过的边界）

### 4.1 Phase 3：`OrderCore`

一个 `reduce(state, event) → { state, effects }`，实时路径与重启重放共用同一份实现；`effects` 是幂等副作用（发通知、arm 计时器），重放时只跑幂等的那几种。

迁移顺序（每切一块，删掉对应的影子状态）：
1. `track()` 的 target 状态转移 → `reduce`；删除 `recover()` 里重复的 switch。
2. `updateMeta()` 的 ThreadMeta 转移 → `reduce`（domain 已有 `applyThreadState`，扩成完整 reducer）。
3. `recover()` 只剩"读 events → reduce → 重跑 effects"。

**硬门。** 实时与重放对同一故障轨迹（取消、替换、迟到事件、重启、乱序）逐项等价；`daemon.ts` 不再持有业务状态机；每切一块，删除对应的 shadow 状态，净行数为负。

### 4.2 Phase 4：客户端收敛

一次等待/取消/重试/结果渲染的实现，入口只剩参数与呈现。保留各入口的授权、等待预算、退出码与文案。SSE 分帧已共享（`CafeSseDecoder`），这一步收敛的是它之上的语义层。

**硬门。** CLI / MCP / Pi / Connector / Web 各自的终止策略与取消语义保持不变（现有测试不动）。

### 4.3 Phase 5：启动、列表、搜索、测试体系

- 启动：`recover()` 之外的六趟扫描（`repairInterruptedCancellations`、`backfillFinalReplyTimestamps`、`backfillFinalReports`、`backfillThreadParticipants`、`backfillSearchIndex`、`restoreLocalRosterWriteScopes`）各自记住"已跑过的位置"，稳态启动只付一次 `CREATE IF NOT EXISTS` 级别的成本。
- 列表/搜索：`channelStats` 在 2 万 Thread 上 6.8 ms（全表 group-by），改为增量计数。
- 测试：`mkdtemp` 与 `waitFor` 的重复收敛；CI 门用确定性计数。

## 5. 验收

### 5.1 性能（只宣称可索引/可增量化的局部热点）

| 场景 | 固定负载 | 今天 | 门禁 |
| --- | --- | --- | --- |
| 单 Thread append | 10k 事件 / 500 B | 0.54 → 3.72 ms（1k→9k） | **确定性计数**：稳态 append 使 `journalIoStats.bytesRead` 与 `prefixHashCalls` 都为 0（比值只作报告） |
| 精确 Order 读 | 100k 事件 | 常数（R83 已验证） | 保持 |
| 跨 Host 补齐 | 断线 1 小时后重连 | 时间窗猜测 | 游标精确，事件集合相等 |
| 列表 | 2 万 Thread | 0.31 ms | 保持 |

**门禁口径（评审修正）**：不用原始 `readSync` 调用数——`exportEvents` 恒有一次 1 字节的分隔符探针，那是 O(1) 的合法操作。计数只统计**导入器与前缀哈希**读的字节和哈希调用。

**不宣称**：全系统 100×、模型时间、跨 Host RTT、冷盘首读。这些是外部项，写进验收只会制造假承诺。

### 5.2 减量账本

逐片记录删掉的是哪套状态/兼容分支/夹具。P2.2 预期删除约 200–300 行产品代码与 `direct-links` 的两处直接操作；P2.0 是净增约 10 行但消除 O(n)。不以 LOC 配额删代码。

### 5.3 可靠性

注入：提交前 SIGKILL、导出磁盘写失败、外部追加、同尺寸替换、断尾、中段坏行、丢 ACK、断线重连、进程中断。核对：未受影响范围继续服务、游标可归零、内存与队列回落、健康页能回答"哪个 Thread 的复制落后多少"。

## 6. 风险

| 风险 | 处置 |
| --- | --- |
| 游标复制改变"多 Host 可见性"的时序 | 三链路 × 明文/TLS 各一个用例；副本 Thread 的读与授权与源 Host 一致（现有 `thread/linked-detail` 测试不动，作为控制臂） |
| `origin_seq` 迁移在老 Thread 上补号不连续 | 迁移按 Thread 内 seq 顺序补，断言 `COUNT(DISTINCT origin_seq) = COUNT(*)` 每个 origin |
| 旧 peer 混合网络 | capability 门控；旧路径只降级为 push，不引入新的不正确行为 |
| 一次改动过大无法二分 | 5 个切片各一笔 commit，每片全量测试绿 |

## 7. 明确不做

- 不改协议语义、TLS 信任、授权规则、关闭选择、用户可见行为。
- 不做 owner 定序（见 §2 的取舍）。
- 不做 Phase 3–5 的实现。
- 不碰生产 `~/.cafe`；不承诺全仓减半。

## 8. 独立评审记录（2026-12-07）

评审者：独立子代理（ecc:architect），「陌生构建者」视角，逐条对码核实。结论：方向成立，但初稿有 4 处 CRITICAL 承重错误。以下逐条记录处理。

| 评审发现 | 严重度 | 处理 |
| --- | --- | --- |
| 初稿说 append 每次付**两次**全文件哈希；实测 `ensureImported` 在签名一致时早返回，稳态只有 `exportEvents` 一次 | CRITICAL | 已改：§0/§3 P2.0 的机制改为「export 侧一次」，并给出实测斜率（0.54→3.72 ms）。修复后实测 0.29→0.28 ms（平坦）。 |
| 初稿的 `UNIQUE(origin_host, origin_seq)` 缺 `thread_id`：每个 Thread 的序号都从 1 开始，第二个 Thread 必然冲突 | CRITICAL | 已改：`UNIQUE(thread_id, origin_host, origin_seq)`。实现时确实踩中（`direct-links` 红了），补了跨 Thread 回归测试。 |
| 中继路径会**重新分配** origin_seq：pair 没有随 envelope 传播，接收方按本地重新编号，同一事件在不同 Host 上位置不同 | CRITICAL | 已改：`appendEvent` 把分配到的 pair **写回 envelope** 并随 fan-out/导出传播；已带 pair 的事件保留原值。协议 `ThreadEnvelope` 增加两个可选字段。 |
| 游标设计有三个未写缺口：新 origin 发现、在线实时触发、child→Root 方向 | CRITICAL | 已改：§3 P2.2 明确了三者；并承认 P2.2 未实施（本轮只落地 P2.0/P2.1）。 |
| 明文网络 origin 退回可变 `host` slug 而非 `hostId` | IMPORTANT | 已知问题，列为 P2.2 前置；实现上先按 envelope 的 `eventHostId ?? host`，与 ADR-0003 的既有身份观一致。 |
| 「唯一键让重复投递变成 `INSERT OR IGNORE`」是错的：按 `event_id` 去重本来就有；用位置键 IGNORE 会丢不同事件 | IMPORTANT | 已改：去重语义仍是 `event_id`；位置冲突抛错而不是忽略。 |
| `pending_events` 用游标触发只是换了键，不是退役条件 | IMPORTANT | 已改：§3 P2.3 明确「最小删除条件是事件声明因果依赖且每个 origin 严格按序号应用」，否则如实写「保留为永久」。 |
| Phase 3 并不依赖 Phase 2：本地 `seq` 已经确定有序 | IMPORTANT | **采纳评审建议，但保留用户拍板的顺序**（见 §1）。评审的 Phase 2a/3/2b 拆分记在 §9.1，供用户下一轮决定是否倒序。 |
| perf 门禁同时写了「计时比值」和「确定性计数」；`readSync === 0` 不可能（1 字节分隔探针） | IMPORTANT | 已改：门禁是确定性计数（`journalIoStats` 的字节/哈希调用 = 0），比值只作报告。 |
| witness 是**两态**（unwritten/appended），不是三态；方法数约 348 不是 343 | MINOR | 已在实现前修正计数口径。 |
| `pending_events` 的读写在**非事务**中（check-then-insert TOCTOU） | IMPORTANT | 记为 P2.3 的必改项。 |

### 8.1 评审建议的另一种顺序（本轮未采纳，留给下一轮）

评审提出把 Phase 2 拆成 2a（P2.0+P2.1 schema）→ Phase 3（本地 reducer）→ 2b（游标复制），理由是 `reduce` 只依赖本地 `seq`，而复制是正交的跨 Host 属性。这个论证成立；本轮仍按用户拍板的 A→B 执行，因为 P2.0/P2.1 已是低风险基础，而 Phase 3 的工作量远大于本轮剩余预算。下一轮若想更早拿到减量，应先切 Phase 3。