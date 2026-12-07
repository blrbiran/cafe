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

1. **顺序：先 Phase 2（跨 Host 复制），再 Phase 3（`OrderCore`）。** 理由：`reduce(state, event)` 的正确性前提是"事件流是唯一、有序的事实"，而今天正是 `pending_events` 在替跨 Host 乱序兜底。先做 Phase 2，Phase 3 的 reduce 只写一次。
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
CREATE UNIQUE INDEX events_origin_seq ON events(origin_host, origin_seq)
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

- `origin_host`/`origin_seq` 由**产生**事件的 Host 分配（`appendEvent` 在同一事务里给自己加一）；转发不重新分配。
- 老事件没有这两列：导入时按 Thread 内 seq 顺序补号，`origin_host` 取 `event_host_id ?? host`。迁移是一次性的，走已有的 `ensureEventColumns` 通道。
- 唯一键 `(origin_host, origin_seq)` 让重复投递变成 `INSERT OR IGNORE` 而不是"读回一段找 id"。

**门禁。** 同一条事件投递三次，events 行数不变；两个 Host 并发分配 origin_seq 不冲突（不同 origin_host）；迁移后的老 Thread 每个 origin 的 origin_seq 从 1 连续。

### P2.2 拉取替代时间窗补齐

删除：`threadBackfill` 方法、`markBackfill`、`saveBackfill`、`flushBackfill`、`BACKFILL_SKEW_MS`、`BACKFILL_BATCH`、`kv["backfill"]`、`kv["backfillSince"]`，以及 `direct-links.test.ts` 里对 `backfillSince` 的两处直接操作（改为断言游标）。

新增：`Methods.threadEventsSince(threadId, originHost, seq, limit)` —— 返回 `origin_seq > seq` 的行（按 origin_seq 升序，有界）。
- 发送方：拉取请求到达时，从自己的 `events` 读；不做权限推导（是否可见由既有授权检查决定，不变）。
- 接收方：`pullThread(threadId, originHost)` 循环拉到空为止，每页应用后推进游标。断线、丢 ACK、重启都塌缩成"游标没前进就再拉"。

**为什么这比时间窗正确。** 今天 `flushBackfill` 用"断线开始时间 − 10 分钟时钟偏移"去猜该补哪些事件；时钟偏了、或某条事件 `at` 落后于它的写入时刻，就会漏。游标是精确位置，不漏不重，也不需要偏斜常数。

**门禁。** 三链路（Root→子、子→Root、离线直连）各一个用例：断线 → 写入 → 重连 → 目标是"源端 events 与目标端 events 的 `(origin_host, origin_seq)` 集合相等"，不再断言"根节点最终看到 done"这种间接信号。丢 ACK 的负对照：逐事件 push 的成功响应被抑制后，游标仍能补齐。

### P2.3 `pending_events` 的触发改为游标

`replayAssignmentEvents` 里"`pendingDependentThreads` 按 id 扫所有暂存行"这一段删除，改为：一条暂存行记 `missing: { origin_host, origin_seq }`；某 origin 的游标推进到它之后，再试一次授权检查。

保留 `missingAssignmentEvidence` 本身（它是授权：证明这条事件确实属于某个真实 assignment），只是不再兼任排序。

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
| 单 Thread append | 10k 事件 / 500 B | 0.54 → 3.72 ms（1k→9k） | 比值 < 1.5 |
| 精确 Order 读 | 100k 事件 | 常数（R83 已验证） | 保持 |
| 跨 Host 补齐 | 断线 1 小时后重连 | 时间窗猜测 | 游标精确，事件集合相等 |
| 列表 | 2 万 Thread | 0.31 ms | 保持 |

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