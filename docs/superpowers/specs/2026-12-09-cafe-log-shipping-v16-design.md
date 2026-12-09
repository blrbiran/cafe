# cafe 架构演进 v16 rev.9：L10 完整版合订本 —— Host 间按接收方位置的日志传送（协议 5）

> 上一版：[v15](2026-12-09-cafe-log-shipping-v15-design.md)。v15 的 §2 是正文，§9（第一次评审）和 §9.2（复审）的处置优先于 §2。本文把这些处置全部并进正文，**没有覆盖正文的评审附录**：本文就是设计本身，v15 只作历史记录。#319 总纲的优先级不变：性能 > 技术债少 > 算法好 > 好维护 > 代码量少。
>
> 与 v15 处置的不同之处都标了「**v16 改**」。一共六处，每处都用一个更简单的机制同时关掉了一个 CRITICAL 和它的处置带出来的问题（§7.3）。
>
> **rev.2（Round 100）**：第三次独立评审（2 CRITICAL、7 IMPORTANT、10 MINOR、新不变量 N22–N28）的处置全部并进正文，同样没有覆盖附录。改动处标「**rev.2**」，每条发现由哪一节关闭见 §13。schema 版本顺延：v4 已被本轮另一项改动占用，阶段 1 是 **schema v5**，阶段 2 是 **schema v6**。
>
> **rev.3（Round 100）**：第四次独立评审的结论是阶段 1 有 0 个 CRITICAL，阶段 2 有 2 个 CRITICAL；另有 7 个 IMPORTANT、9 个 MINOR。处置全部并进正文，改动处标「**rev.3**」，每条发现由哪一节关闭见 §14。主要变化：日志身份加纪元历史表 `log_epochs`（S2-C1）；去掉发送方的视界过滤（S2-C2）；墓碑改为按时间门控（I1，关闭 rev.2 的开放点 4）；纪元按需打开，`EPOCH = 2^32`（I2）。
>
> **rev.4（Round 100）**：对阶段 1 的 rev.3 增量做了一次独立评审，结果是 1 个 CRITICAL、2 个 IMPORTANT、6 个 MINOR。处置全部并进正文，改动处标「**rev.4**」，每条发现由哪一节关闭见 §15。主要变化：
> - 删除后重建的 Thread 不再永远显示滞后（C1）：第一次插入时用墓碑给 `origin_seq_max` 播种；`advance` 的条件改为「Thread 在本机存在」。
> - 暂存行按本机的暂存时间 `staged_at` 过期，不再按起源时间（I-A）。
> - 阶段 1 的扇出保留 `meta.from.host` 与 `parentHost`。曾经作为子 Host 运行过的 Host 当上 Root 时，重跑回填（I-B）。
>
> **rev.5（Round 101）**：对阶段 1 的 rev.4 增量又做了一次独立评审，结果是 1 个 CRITICAL、5 个 MINOR，另有一个现存代码缺陷。同时并入 Round 101 的一项代码改动：Agent ID 只在签发它的 Host 上恢复（`b2a259b`）。改动处标「**rev.5**」，每条发现由哪一节关闭见 §16。主要变化：
> - rev.4 的播种只播**本机 origin**（C-1）。远端 origin 不播种：它们的滞后是真实的，由拉补在一个周期内了结。rev.4 把本机的墓碑快照当成远端 origin 的 `applied`，遮住了从 1 重新编号的远端重建者的真实位置，事件会丢。
> - Agent ID 绑定签发它的 Host，所以阶段 2 不需要处理「换了 Host 的 Agent」，§12 #5 关闭。阶段 1 扇出并集里的 `registry` 查找保留，但理由改了（§3.3）。
> - `pullThread` 的现存缺陷记入 §1(i)：同一 origin 的缺口超过一页时会反复取同一页。阶段 1 依赖这个修复。
>
> **rev.6（Round 101）**：对 rev.5 的阶段 1 又做了一次独立评审，结果是 0 个 CRITICAL、2 个 IMPORTANT、5 个 MINOR，全部并入，改动处标「**rev.6**」，每条发现由哪一节关闭见 §17。**阶段 1 按本版实现。**主要变化：
> - 拉补的内存游标总是推进，只有写库的 `advance` 以「Thread 在本机存在」为条件；另加一张内存表，记 Thread 不存在时被拒的最高序号，用作拉取起点和 Root 比对的已到达位置（I-1，§4.6）。
> - 同一页里先于创建排序的孤儿不再被越过：按逐条结果，把该 origin 的推进封顶在孤儿之前，下一轮重取（I-2，§4.6）。
> - 播种挪到 `nextOriginSeq`，与序号下限是同一个判断（M-d，§3.5）。
>
> **rev.7（Round 102）**：阶段 1 已按 rev.6 实现并合并（§18）。阶段 2 随后做了一次独立评审，结果是 1 个 CRITICAL、7 个 IMPORTANT、11 个 MINOR，全部并入，改动处标「**rev.7**」，每条发现由哪一节关闭见 §19。主要变化：
> - 接收方位置的键加上**相关性模式**：`log_received(peer, log_id, mode, …)`，Root 与子 Host 互换角色后从 0 开始，不再永久跳行（C1，§4.1）。
> - 阶段 2 **删掉 `origin_seq_max`** 及其触发器、`advance` 与 `lag()`；复制滞后改为按链路的日志滞后（I4、M7，§4.9）。
> - 页扫描一条语句、带行预算；发送方在只有无关提交时发「只带位置」的帧（I5、I7、M5，§4.3、§4.4）。
> - 删除后又被指派的 Host 用按 Thread 的 `log/prior` 补历史；`prior` 照常查墓碑，除非加入事件本身通过时间门控（I2、I3，§4.5）。（rev.8 改为「位置永不越过孤儿」，见下。）
> - 空日志没有纪元，`after = 0` 永远相容（I1）；发送方发现「对端见过我已经没有的行」时，接收方带 `includeOwnOrigin` 从 0 重新引导，把丢掉的本机起源行要回来（M10，§4.4、§11）。
>
> **rev.8（Round 102）**：rev.7 的阶段 2 又做了一次独立评审，结果是 2 个 CRITICAL、6 个 IMPORTANT、11 个 MINOR，全部并入，改动处标「**rev.8**」，每条发现由哪一节关闭见 §20。主要变化：
> - 提交钩子遇到不在相关性缓存里的 Thread 时，在 `COMMIT` 之后读一次 `thread_hosts` 并填缓存，不再因 LRU 淘汰漏送（CRIT-1，§4.3）。
> - `log/prior` 的持久待补表、溢出重引导与 `cont` 标记都删掉，换成一条规则：**位置永不越过孤儿**。接收方停在第一个孤儿之前，取回那个 Thread 的历史（包括它自己起源的行），再重请求。崩溃或 `mismatch` 之后同一个孤儿会再来，再触发（CRIT-2、I-2、I-3、M-8，§4.5）。
> - 扫描用 `COALESCE(origin_host, event_host_id, host)`，不再漏掉 Round 86 之前的行（I-1）；相关性只看 `since`，`since` 按页缓存，预算只按时间且时钟可注入（I-5，§4.4）。
> - 请求带代号 `gen`，迟到的响应不再盖掉重置（I-4）；`log_epochs.hi` 记每个纪元发出过的最高 rowid，本机起源恢复不再因删除误报（I-6，§4.4）。
>
> **rev.9（Round 102）**：对 rev.8 的窄范围复审，结果是 2 个 CRITICAL、1 个 IMPORTANT、6 个 MINOR，全部并入，改动处标「**rev.9**」，见 §21。主要变化：
> - 孤儿判断挪到证据检查**之前**：从 TLS 的 Root 收到的 Agent 事件，不会再先被证据检查暂存或拒绝、从而越过修复（CRIT-A，§4.5）。
> - 持久的修复标记 `thread_repairs`：修复中途停下（历史的创建已提交、其余还没到）时，Thread 已存在，但它的行仍按孤儿处理，修复会再触发（CRIT-B，§3.7、§4.5）。
> - `fromRoot` 的页扫描只取元数据，相关行的 `json` 用固定长度的 `IN` 再取（IMP-1，§4.4）。

## 0. 状态与读法

- **本文只有设计，没有代码。** 实现的前提是一次 0 CRITICAL 的独立评审（Round 99 用户拍板）。第三次评审有 2 个 CRITICAL，已在 rev.2 并入（§13）。第四次评审在阶段 1 上是 0 CRITICAL，在阶段 2 上有 2 个 CRITICAL，已在 rev.3 并入（§14）。所以阶段 2 还要再评审一次。rev.4：阶段 1 的 rev.3 增量又做了一次小范围的独立评审，结果是 1 个 CRITICAL，已在 rev.4 并入（§15）。rev.5：rev.4 的增量再评审一次，结果仍是 1 个 CRITICAL（播种遮住远端位置），已在 rev.5 并入（§16）。rev.6：rev.5 的阶段 1 再评审一次，结果是 0 个 CRITICAL，IMPORTANT 与 MINOR 已在 rev.6 并入（§17）；阶段 1 按 rev.6 开始实现（§12 #1）。rev.7：阶段 1 已实现并合并（§18）；阶段 2 的独立评审有 1 个 CRITICAL（C1，角色互换后跳行），已在 rev.7 并入（§19）。rev.8：rev.7 的阶段 2 又做了一次独立评审，结果是 2 个 CRITICAL（CRIT-1 缓存淘汰后漏送；CRIT-2 `log/prior` 待补项会丢、溢出会循环）、6 个 IMPORTANT、11 个 MINOR，已在 rev.8 并入（§20）。**rev.9（当前版本）**：对 rev.8 的窄范围复审有 2 个 CRITICAL（CRIT-A 证据检查先于孤儿判断；CRIT-B 修复中途停下后漏行）、1 个 IMPORTANT、6 个 MINOR，已在 rev.9 并入（§21）。按 Round 99 的规则，阶段 2 还要一次 0 CRITICAL 的独立评审才能开始实现，范围是 §21 列出的各节。
- **先做存储层（阶段 1，§9）。** 存储层不改协议，在协议 4 下就能单独上线并单独评审。链路层（阶段 2，协议 5）要等存储层合并以后才开始。
- 阅读顺序：§2 模型 → §3 存储层 → §4 链路层 → §5 不变量 → §7 前两次评审的追溯 → §13 第三次评审的处置 → §14 第四次评审的处置 → §15 阶段 1 rev.3 增量评审的处置 → §16 阶段 1 rev.4 增量评审的处置 → §17 阶段 1 rev.5 评审的处置 → §18 阶段 1 实现说明 → §19 阶段 2 rev.6 评审的处置 → §20 阶段 2 rev.7 评审的处置 → §21 阶段 2 rev.8 复审的处置 → §8 备选方案与推荐 → §9 分阶段。

## 1. 现状（main @ Round 100，`92b1b80`，对码）

Host 间复制靠「推送 + 事后比位置 + 拉补」三层叠起来：

| 机制 | 位置（`packages/daemon/src`） | 做什么 |
| --- | --- | --- |
| 推送 | `daemon.ts` `publishRecordedEvent` → `uplink.notifyBatched` / `fanOutToChildren` | 发布时每提交一帧 `thread/events`。Root 的扇出按**内存** `registry` 选子 Host |
| dirty 集 | `markBackfill`（4 处调用）、`saveBackfill`、kv `replicationDirty`/`backfill` | 子 Host 在 Root 离线时记下写过的 Thread；每次标记都把整个数组重写进 kv。启动时读这两个 kv（`daemon.ts` 约 779 行） |
| 子 Host 重试 | `retryReplication` → `flushBackfill`（每 2 s）：dirty 遍、`pullLagged`、`askAhead` | `askAhead` 发 `thread/replication-state`，带最近 500 个或本周期碰过的 Thread |
| Root 提示 | `replicationHints`、`sendReplicationHints`（每 2 s）→ 子 Host 的 `replicationTouched` | 告诉子 Host「这些 Thread 推给过你」，让它下一个周期去比 |
| Root 拉子 Host | `pullFromChild`（`thread/replication-dirty`）、`pullFromChildren`（`persistentLag`），以及 `replicationState` 处理函数里的反向拉取 | Root 从子 Host 补自己缺的 |
| 拉取本身 | `replication.ts` `Replication`（229 行）：每个 `(Thread, origin)` 一次 `thread/events-since`，按时间 k 路归并 | 补洞 |
| 位置 | `origin_seq_max.max_seq`/`applied`（触发器维护）、`lag()`、`advance` | 每个 `(Thread, origin)` 已无洞到达的位置 |

这些机制都在猜「对方收到没有」。对码时看到的代价：

- **主线程开销。** Root 的 `replicationState` 处理函数对请求里的每个 Thread（上限 1000）各发 2 条查询（`originsOf`、`reachedOf`）。在负载下，每个活跃的子 Host 每 2 s 来一次。Round 98 的测绘里，主线程的瓶颈就是 `commitGroup` 加上 SQLite `run`。
- **空闲不为零。** 只要上一个周期有活动，就有提示帧和比对请求。
- **与推送赛跑的拉取和 `advance` 写**：`persistentLag` 只是把它们推迟了一个周期。
- **可证明的缺口与现存行为**：
  - (a) **孤儿事件**（rev.2 更新）：回复先于创建到达时，`writeRecordedEvent` 先 `rememberEvent`，之后 Thread 不存在就不写。Round 100 的临时修复（`fa529d1`）加了内存集合 `orphanEvents`（上限 1 万，重启即丢）：这样的 id 仍留在 `seen` 里，同时记为孤儿；Thread 建起来以后再收到同一事件，就照常应用。它修好了「之后的重送被当重复丢掉」，但孤儿事件**本身**仍然没写进任何地方，只能等对方重送；在协议 4 下，重送靠拉补路径碰巧经过。阶段 1 用「孤儿不进 `seen`」替换这个集合（§3.4）。
  - (b) Root 重启后、子 Host 的 Agent 还没注册时，扇出找不到该子 Host（v14 §9 #2）。
  - (c) `askAhead` 只比最近的 500 个 Thread。
  - (d) **已持有事件的重送不是无副作用的**（rev.2）：`seen` 在重启后是空的，重送的已持有事件会再走 `noteHostSeen`、`updateMeta`（`lastActivityAt` 可能被旧事件往回改）和发布。
  - (e) **`stopped` 被当成跳过**（rev.2）：`writeRecordedEvent` 在 `this.stopped` 时返回 `skipped`，调用方分不出「确定跳过」和「没做」。
  - (f) **删除后的重建今天能工作**（rev.2）：`deleteThreads` 同时删掉 `origin_seq_max`（`store.ts` 约 1984–1987 行），重建的 Thread 从干净状态开始。墓碑设计不能破坏这一点（§3.5）。
  - (g) **断电后 `origin_seq` 重用**（rev.2）：`nextOriginSeq` = 本 Thread 中该 origin 的 `MAX(origin_seq) + 1`（`store.ts` 约 1416–1426 行）。WAL 尾丢失后，已经发出去的序号会再分给新事件，两个方向都会发生。
  - (h) **`lastActivityAt` 会往回走**（rev.3，I7，现存缺陷，**本轮已在代码里修**）：`daemon.ts` 约 6163 行 `meta.lastActivityAt = env.at`，`contentActivityAt` 同样（约 6167 行）。晚到的旧事件会把它们改小，`scheduleMeta`（约 5469 行）150 ms 后把这个值写进 `threads.last_activity`。本轮另一项改动把两者都改成 `max(旧值, env.at)`，不在本设计的范围内；本文把它当作已修复的前提。即使修好，发送方的 `last_activity` 仍然落后于已提交的事件，最多 150 ms（§3.5 S2-C2 的理由之一）。
  - (i) **`pullThread` 一次调用只读一次起点**（rev.5，现存缺陷，round-101 @ `b2a259b` 对码，**本轮另一项改动正在代码里核实并修**）：`replication.ts` 156 行 `const applied = store.replication.appliedOf(threadId)` 在调用开始时读一次，循环里每一轮都用 174 行 `seq = applied.get(originHost) ?? 0` 作起点。204 行的 `advance` 只写库，不更新这个 Map。所以同一个 origin 的缺口超过一页（`Replication.PAGE` = 500）时，下一轮从同一个 `seq` 再取，拿到的是同一页。已持有的行由 `holds` 跳过，所以不会重复写，但这个 origin 停在第一页，可能一直取下去。阶段 1 **依赖这个修复**：rev.5 让远端 origin 的重建滞后交给拉补了结（§3.5），而一个旧行很多的 Thread，正好是需要拉不止一页的情形。修复本身不在本设计的范围内；本文把它当作前提，与 §1(h) 相同。
    - **rev.6**：已由 `7c9fe1e` 修复（合并于 `ca9b72f`）：204 行写库以后，207 行把本页推进到的序号写回内存的 `applied`，下一轮从那里取。阶段 1 给 `advance` 加的「Thread 在本机存在」条件（§4.6）**只管 204 行的写库**，207 行的内存更新总是执行（I-1）；否则一个不存在的 Thread 又会退回到反复取第一页。上线顺序见 §9 第 0 步（M-b）。

## 2. 模型

**每条「子 Host ↔ Root」链路的每个方向，都是一条有序日志的传送：按发送方的落盘顺序，位置由接收方持有。** 两个方向互相独立，Root 和子 Host 用同一套代码。直连（ADR-0004）仍是 live-only、尽力而为，不进日志。

- **发送方日志** = 本机 `events` 表，按 rowid 排序。rowid 由存储层保证单调、跨崩溃不重用（§3.1）。单连接、串行事务，所以 rowid 顺序 = 提交顺序 = 本机的因果顺序。
- **日志身份**（rev.2；rev.3 改）= `(logId, epoch)`。`logId` 换库时变，`epoch` 每次打开日志时变（§3.1）。发送方把它打开过的每个纪元记在 `log_epochs` 里。接收方请求时带上它上次见到的身份，由发送方对照 `log_epochs` 判断这个位置是否仍然是本日志历史的前缀（§4.4），从而识别换库和恢复的旧库。
- **接收方位置** = `(peerKey, logId, mode) → { epoch, pos, priorCursor?, ownOrigin? }`（rev.8 删去 `priorThreads`）：已经应用（或确定地越过）的最后一个发送方 rowid，以及最近一次被发送方确认相容的纪元（rev.3）。`mode` 是发送方对这条链路用的相关性规则（rev.7，C1，§4.1）：同一个日志在不同规则下选出的行不同，一个规则下越过的位置对另一个规则没有意义。
- **发送方从不认为某个位置「已送达」。** 它只在内存里记着本连接上「送到了哪里」（`sentUpTo`），断开即丢。
- **缺口在帧到达时发现**：每帧带 `after`，接收方的位置 ≠ `after` 就丢弃整帧，从自己的位置分页追赶（go-back-N）。
- **相关性**：Root → 子 方向按持久的 `thread_hosts` 过滤（§3.3）。子 → Root 方向按 origin 过滤（§4.2）。帧和分页用**同一个**相关性函数。

## 3. 存储层（阶段 1，不改协议）

### 3.1 单调的日志位置：每次打开日志开一个新 rowid 纪元（关 C3、R4；**v16 改**；rev.2：I4、C2；rev.3：S2-C1、I2、MINOR 4）

- kv `logId`：建库时随机生成，从不改变（纪元用尽时例外，见下文）。
- **纪元历史表**（rev.3，S2-C1，替代 rev.2 的 kv `logEpoch`）：

  ```sql
  CREATE TABLE log_epochs (n INTEGER PRIMARY KEY, run TEXT NOT NULL) WITHOUT ROWID;
  ```

  每次打开日志追加一行：`n` 比表里最大的 `n` 大 1（空表时为 1；换号重建以后表里有一行种子，见「纪元用尽」，rev.4）；`run` 是这次打开时新生成的 64 位随机数。当前纪元就是 `n` 最大的那一行。表只增不删，每行约 30 字节；容量上限 2^21 行（见下），实际行数等于「写过事件的运行次数」。
- 常量 `EPOCH = 2^32`（rev.3，I2；rev.2 是 2^36）。`node:sqlite` 默认把整数读成 JS number，精确上限是 2^53，所以最多 2^21 个纪元。每个纪元能装 4.3×10^9 个事件，按 1000 事件/秒算约 50 天，之后在运行中换下一个纪元（见「纪元用尽」）。
  - 为什么改小：rev.2 每次启动都开一个纪元，2^17 个纪元在崩溃循环下大约 15 天就用完（launchd 约每 10 s 重启一次）。2^21 个纪元，加上下面的「按需打开」，让崩溃循环不再消耗纪元。
- **只有持写租约的 Store 打开日志**（rev.2，I4）。`Store` 的构造函数不再碰纪元：
  - 守护进程在 `acquireWriterLease`（`index.ts`）之后构造 `Store`（`daemon.ts` 约 580 行），然后调用 `store.armLog()`。这一步不碰纪元，只允许这个 Store 之后打开日志。rev.4（MINOR 4）：墓碑的内存集合（§3.5）也在这一步读入，不在 `Store` 构造函数里读。只读事件的非租约 Store（CLI、connector、Supervisor）不付这次读，也不会拿着一份过期的集合。
  - 其他打开 `Store` 的地方不调用它：自带 Store 的 Supervisor（`supervisor.ts` 258 行）、connector CLI（`cli/src/connector.ts` 170、184 行）。它们只读事件，或者只写别的表。测试见下文。
  - 事件插入辅助函数在日志未打开时**抛出**（`log_not_open`）。这样非租约的 Store 不可能插事件，也不可能各开一个纪元、互相顶掉对方的纪元。
- **按需打开**（rev.3，I2）：纪元在本次运行**第一个插入事件的工作单元开始之前**打开，而不是在启动时。从没写过事件就崩溃的运行（崩溃循环的常见情形）不消耗纪元。
  - 一个 `BEGIN` 事先不知道之后会不会插入事件，所以由插入事件的入口自己声明：`writeRecordedEvent` 的调用方、`appendEvent` 的调用方、启动时 journal 导入的 `importPage`，在打开或加入工作单元（`store.group`、`store.transaction`）**之前**调用 `store.ensureLogOpen()`。
  - `ensureLogOpen()` 在日志已打开、且纪元没有接近用尽时，只比较一个标志和一个整数，不发语句。
  - 否则它的行为与 `durably()`（`store.ts` 约 982–987 行）相同：没有打开的事务时直接开纪元；在一个打开的组的**两个单元之间**（`grouped` 且没有 savepoint），先提交这个组，再开纪元；在事务体内调用就抛出（这是接线错误，测试能发现）。
  - 没有调用 `ensureLogOpen()` 就走到插入辅助函数，同样抛出 `log_not_open`，不会静默地在旧纪元里写。
  - `armLog()` 之前调用 `ensureLogOpen()` 也抛出 `log_not_open`。
  - **rev.4（MINOR 2）的五条加固**：
    1. **快路径也断言位置**：日志已打开时，`ensureLogOpen()` 仍然检查「不在事务体内」，也就是 `db.isTransaction && (!grouped || savepoints > 0)` 时抛出。它只读两个属性，不发语句。否则接线错误只在每次运行的第一个事件上暴露，之后的调用永远走快路径、测试抓不到。
    2. **先提交组之后重查**：在组的两个单元之间，`ensureLogOpen()` 先 `commitGroup()`。`commitGroup` 里的 `runAfterCommit`（`store.ts` 约 1014 行）可能记录事件，而那条路径自己的 `ensureLogOpen()` 已经开了纪元。所以提交组以后要再看一次「已打开」标志，已打开就直接返回，不再开第二个纪元。
    3. **`synchronous = NORMAL` 放进 `finally`**：开纪元的事务失败（例如 `SQLITE_BUSY`、断言不成立）时，连接也必须回到 NORMAL。否则之后的每个组都按 FULL 提交，页数门禁之外多出一次 fsync。
    4. **插入辅助函数断言 `nextRowid < base + EPOCH`**，不成立就抛 `InvariantError`。它与 `ensureLogOpen()` 里 `base + EPOCH − 2^20` 的换纪元判断是两道独立的检查：后者漏了（例如某条路径插入超过 2^20 行），前者保证不会写进下一个纪元的区间。
    5. **在操作的第一个写之前调用**，不是在插事件之前。`ensureLogOpen()` 可能先提交当前的组；如果操作已经写了别的表，这一步就把同一个操作拆进两个单元，前一半先提交。例子：`daemon.ts` 约 4394 行先 `ownerDelivery.put`，再 `writeRecordedEvent`，`ensureLogOpen()` 必须放在 `put` 之前。表驱动测试（N24）按入口逐一核对：每个会插事件的入口，`ensureLogOpen()` 是它在本单元里的第一个调用。
- **测试里的 Store**（rev.3，MINOR 4）：测试辅助工具不持写租约。
  - 共用的测试 Store 工厂在构造后调用 `armLog()`。经由守护进程入口插事件的测试，入口已经调用 `ensureLogOpen()`，由按需打开覆盖。
  - 直接 `new Store()` 再调 `appendEvent`/`importPage` 的测试辅助函数，要自己先调 `armLog()` 和 `ensureLogOpen()`。漏了就抛 `log_not_open`，测试立即失败，不会静默写进旧纪元。
- **开纪元**（`ensureLogOpen()` 里的那一步）：
  1. `PRAGMA synchronous = FULL`。这一步必须在事务外：SQLite 不允许在事务内改 `synchronous`。
  2. 在一个事务里：`n = MAX(log_epochs.n) + 1`；`n ≥ 2^21` 就 fail-stop，由下次启动的换号重建处理（rev.4，见「纪元用尽」）；`base = n × EPOCH`；断言 `MAX(events.rowid) < base`，不成立就拒绝打开（不变量破坏）；`INSERT INTO log_epochs(n, run)`，`run` 是新随机数；`COMMIT`。
  3. `PRAGMA synchronous = NORMAL`，放在 `finally` 里，第 2 步失败也执行（rev.4，MINOR 2）。第 2 步成功后 `nextRowid = base`。
- **为什么够**：FULL 提交使它之前的整个 WAL 持久，所以 `log_epochs` 的新行落盘了。上一次打开发出过的任何 rowid（包括断电时随 WAL 尾一起丢掉的）都落在更小的纪元里，这一次的 rowid 全部 ≥ `n·EPOCH`。所以不需要干净关停标记，也不需要 `eventsRowidFloor`。v15 的 R4 是「标记在 NORMAL 下不持久」，这个问题随标记一起消失。按需打开不改变这个论证：rowid 只在纪元提交之后才发出。
- **为什么要 `run` 和历史表**（rev.2，C2；rev.3，S2-C1）：纪元号只防**同一个库**的回退。从备份恢复的库停在某个旧纪元，重新打开后得到的纪元号，可能与接收方见过的纪元号相同，也可能更大：恢复后先重启一次、再重启一次，才连上接收方，纪元号就已经超过接收方记的值。rev.2 让接收方按「纪元号更小就重置」判断，这时就会误判为相容，跳过恢复后这条历史在相同 rowid 区间里的新行。rev.3 改为由发送方判断：**接收方记的 `{n_R, run_R}` 相容，当且仅当 `log_epochs[n_R].run == run_R`**。同一个库的历史里，每个 `n` 只对应一个 `run`；恢复出的分支重新打开的纪元有新的 `run`。所以这个条件恰好表示「接收方的位置是本日志当前历史的前缀」（§4.4）。
  - 边界情形：备份是在纪元 `n_R` 期间做的，所以恢复的库里 `log_epochs[n_R]` 与接收方记的相同，而接收方的 `pos` 可能超过恢复后库里 `n_R` 纪元的最后一行。这仍然安全：恢复后新写的行都在更大的纪元里，rowid > `pos`，一行不漏。恢复丢掉的那段 `n_R` 纪元的行，与 WAL 尾丢失一样，发送方自己也没有了。
- **所有** `INSERT INTO events` 走同一个辅助函数，显式写 `rowid = nextRowid++`。包括 `appendEvent` 和 `importPage`，今天两处各写一遍 INSERT（I8）。
  - `nextRowid` 永不回退：回滚留下的 rowid 空洞无害。
  - 每次插入不多发任何语句。
- **纪元用尽**（rev.3，I2）：
  - **单个纪元写满**：`ensureLogOpen()` 每次都比较 `nextRowid > base + EPOCH − 2^20`，成立就在这个单元之前按上面三步开下一个纪元。2^20 的余量大于任何一个单元能插入的事件数。按 1000 事件/秒，约 50 天发生一次。运行中换纪元以后，链路上的接收方会看到帧的纪元变了，按 §4.4 重新请求一页，由发送方确认相容，多一个往返。
  - **纪元号用尽**：不再 fail-stop，而是在持租约的守护进程启动时、`armLog()` 之前，做一次**换号重建**，在一个 `BEGIN IMMEDIATE` 里完成：
    1. 按 rowid 顺序把 `events` 复制进一张新表，rowid **从 1 起**连续编号（rev.4，MINOR 1；rev.3 写的是从 `1 × EPOCH` 起），再替换旧表并重建索引和触发器（就地 `UPDATE rowid` 可能与尚未移动的行冲突）。`events` 的主键是 `event_id`，其他表不引用它的 rowid（搜索索引按 `event_id` 关联），所以重新编号不改变任何引用。
    2. 清空 `log_epochs`，再**写一行种子** `n₀ = ⌊N / EPOCH⌋`（`N` 是行数，`run` 取新随机数）；生成新的 `logId`。rev.8（M-7，阶段 2）：旧 `logId` 追加进 kv `retiredLogIds`，对端带着它来请求时不武装本机起源恢复（§4.4 情形 1）；种子行的 `hi` 写 `N`。
       - rev.4（MINOR 1）：rev.3 从 `1 × EPOCH` 编号又清空 `log_epochs`，下一次开纪元得到 `n = 1`、`base = EPOCH`，正好撞上重建后的第一行，「`MAX(rowid) < base`」的断言让守护进程打不开日志。
       - 有了种子行，下一次开纪元得到 `n₀ + 1`，`base = (n₀ + 1)·EPOCH > N`。通常 `N < 2^32`，种子就是 `n₀ = 0`，下一个纪元是 1。
    3. 镜像和搜索的水位按新编号换算（它们记的是 rowid）。
    4. **`thread_hosts.since` 全部改为 0**（rev.5，M-1）。`since` 也是 rowid（§3.3），rev.4 漏了它。不按新编号换算：新 `logId` 让每个接收方从 0 引导（§4.8），而 `since = 0` 时「`since ≤ rowid`」对每一行都成立，这个 Thread 的全部相关行都作为条目送出，不需要 `prior`，与回填的行（`since = 0`）相同。换算反而要为每一行查一次新旧 rowid 的对应关系。
  - **什么时候算「将用尽」**（rev.4，MINOR 1）：
    - **启动时**：`MAX(log_epochs.n) ≥ 2^21 − 16` 就做换号重建。
    - **运行中**：`ensureLogOpen()` 算出的 `n ≥ 2^21` 时，抛 `InvariantError` 并 fail-stop，下次启动做换号重建。不在运行中重建：重建要重写整张 `events` 表，而运行中有打开的链路和组。
    - 为什么余量是 16：一次运行里，除了第一次打开，只有纪元写满才再开纪元，每次要 4.3×10^9 个事件（按 1000 事件/秒约 50 天）。启动时留 16 个，一次运行要连续运行约两年才会用完余量。
  - 换号重建以后，每个接收方都看到新的 `logId`，按 §4.8 从 0 引导一次，已持有的行由 `holds` 跳过。按需打开时，2^21 次写过事件的运行实际上不会出现。测试注入小的 `EPOCH` 和小的纪元号上限，覆盖这两条路径。
- **`events` 不得 VACUUM。** `events` 的主键是 `event_id TEXT`，rowid 是隐式的，VACUUM 可能给它重新编号。今天代码里没有 VACUUM；将来要加，就必须同时换 `logId`（M2）。
- rowid 冲突（`events` 的 rowid 主键约束）是不变量破坏，fail-stop（R11）。
- 顺带删除：`deleteThreads` 里为镜像和搜索水位做的 `clampTo` 钳制。rowid 不再重用，就不需要它了（M6）。
- **跳号的两个副作用**（rev.2，MINOR 4），都计入阶段 1 的 +1% 页数门禁：
  - **镜像滞后显示**：`journal-mirror.ts` 的 `lag = MAX(rowid) − cursor`。纪元跳过以后，游标还在上一个纪元，这个差会显示约 2^32（rev.3）。改为：`lag = MAX(rowid) − max(cursor, base − 1)`，游标落在旧纪元时，再加上 `(cursor, base)` 里的行数（`/api/health` 读取时数一次，不在提交路径上）。
  - **varint 变长**：今天的规模下 rowid 约 3 字节。rev.3 改成 `EPOCH = 2^32` 以后：
    - 表 B 树的键（varint，每字节 7 位）在 `n ≤ 7`（rowid < 2^35）时是 5 字节，之后到 `n < 1024` 是 6 字节。rev.2 的 2^36 一开始就是 6 字节。
    - 每个 `events` 索引条目里的 rowid 是记录格式里的整数，[2^31, 2^47) 区间都是 6 字节，所以与 rev.2 相同，每个索引条目多 3 字节。
    - 也就是说，`2^32` 只在前几个纪元给表键省 1 字节，索引条目没有改善。

### 3.2 提交行表：帧由提交出来的行构造，而不是由发布路径构造（关 C1、R1、R5、R7；rev.2：MINOR 2）

- `Store` 为当前最外层事务维护一张内存**行表** `journal`，里面的项按发生顺序排列：
  - 事件行 `{ rowid, threadId, originHost, originSeq, json, via? }`。`via` 是这一行从哪条 Host 链路收进来的（本机起源的行没有）。`originHost`/`originSeq` 取自列，不取自 JSON（rev.2，MINOR 8）。
  - `thread_hosts` 新增项 `{ threadId, host, since }`（§3.3）。**rev.7（I7）**：阶段 1 的实现没有带 `since`（`store/thread-hosts.ts` 12、107 行的 `add` 项只有 `threadId`、`host`），因为阶段 1 的读者（扇出）不看它。阶段 2 加上：提交钩子组帧时，本次提交里加入的 `(Thread, 对端)` 要用它过滤「同一次提交里先于加入点的行」并决定 `prior`（§4.3、§4.5）。缓存里已有的项不需要 `since`：它们来自更早的提交，`since` 必然小于本次提交的任何 rowid。
  - ~~事件行另加本机的 Thread 内序号 `seq` 与 `type`（rev.7，I2），用于条目的 `cont` 标记。~~ rev.8：`cont` 删除（§4.5），`seq`、`type` 不再需要。**rev.8（M-2）：事件行加 `at`**（`env.at`，插入时已知，`store.ts` 约 1358 行 `journal.push` 处），给帧的 `prior` 块算 `joinAt`（§3.5）。
  - **rev.8（M-1）：提交钩子先看行表里的 `add` 项，再看缓存。** 钩子第一步把 `add` 并入缓存（上面第 1 步），所以组帧时缓存已经说「相关」，`rowid < since` 的行会既作为条目、又作为 `prior` 送出（破坏 N5）。组帧对每个 `(Thread, 对端)` 先查本次行表的 `add` 项：有就按 `since ≤ rowid` 判断；没有才看缓存（§4.3）。
  - 相关性缓存的填充项与失效项（rev.2，I1，§3.3）。
- **随回滚截断**，与今天的 `committed.length` 用同一组位置：
  - `SAVEPOINT` 记下长度，`ROLLBACK TO` 时截回去。
  - `ROLLBACK`、`COMMIT` 失败、`lostWholeTransaction` 时清空。
  - 实现上，这四处与 `committed` 共用一个辅助函数，不允许各写一份（R7）。
- **提交钩子** `onCommitted(journal)`：在 `commitGroup` 和最外层 `transaction()`（`durably()` 也走它）的 `COMMIT` 成功之后、`onGroupCommitted` 与 after-commit 动作之前调用（R5）。钩子按顺序做三件事：
  1. 按顺序把行表里的缓存项（新增、填充、失效）应用到相关性缓存（R1：缓存先更新，再组帧）。
  2. 交给链路层组帧（§4.3）。
  3. 清空行表。
- **帧显式进 `outbox`**（rev.2，MINOR 2）：`commitGroup` 在 `COMMIT` **之前**就把 `grouped` 清掉了（`store.ts` 约 945 行），所以钩子运行时 `outboundGate.held()` 为假，经 `Peer.send` 发出的帧会绕过闸门、跑到本组已扣下的帧前面。链路层因此不走 `send` 的闸门判断，而是显式调用 `outboundGate.defer(...)`，把日志帧**追加到 `outbox` 队尾**，排在本组其他所有帧之后，随后 `onGroupCommitted` 放行（R6）。独立事务（最外层 `transaction()`，此时没有打开的组，`outbox` 为空）在钩子之后立即 `releaseOutbox()`。
- **`Peer` 的接口**（rev.3，MINOR 7；**rev.4：属于阶段 2**，MINOR 6）：阶段 1 的提交钩子不组帧，不调用这个方法，所以它和 N4 都放到阶段 2 实现和验收。阶段 1 的扇出仍走今天的 `notifyBatched`，由今天的闸门扣到 `COMMIT` 之后。`send`、`transmit`、`sendNow` 今天都是私有的（`protocol/src/peer.ts` 176–192 行），`transmit` 只在 `gate.held()` 时才 `defer`。新增公有方法 `Peer.enqueueAfterCommit(data)`：
  1. 有待发的 `notifyBatched` 批（`this.batch`）时，先把这一批编码，经 `gate.defer` 追加到 `outbox` 队尾，并清掉 `this.batch`。
  2. 再把 `data` 经 `gate.defer(() => this.sendNow(data))` 追加到队尾。
  - 两步都**不**看 `held()`。
  - 为什么批要排在日志帧之前：任何非批量的帧都会先冲掉批（`send` 第一步就是 `flushBatch`），所以钩子运行时还在的批，里面的项都产生于本组最后一个已排队的帧之后、日志帧之前。按这个顺序追加，线路上的顺序就是产生顺序。
  - 不做第 1 步时：批的冲刷微任务排在组提交的微任务之后，`outbox` 放行以后它才运行，批会排到日志帧**之后**。阶段 2 里批只装 live-only 事件，这样乱序本身无害；但固定成产生顺序，N4 的闸门顺序测试才有确定的期望值。
  - 关闭的 `Peer` 上，`sendNow` 本来就什么都不做。
- **钩子异常安全**（rev.2，MINOR 2，N28）：钩子整体包在 `try` 里。任何一步抛出：
  - 清空行表；相关性缓存整个作废（下次未命中时从表里重读）。
  - （阶段 2）把每个 `live` 对端设为 `catchup`，并给它入队一帧 `log/append { id, epoch, catchup: true }`，接收方据此从自己的位置分页（§4.3）。这一步也失败，就关闭该链路；重连从位置分页。
  - 已提交的数据不受影响，所以不 fail-stop。
- 发布路径（`publishRecordedEvent`）在阶段 2 **不再向 Host 链路发落盘事件**，只发 live-only 事件（心跳），方法仍是 `thread/events`，不带位置。订阅者、UI、SSE 不变。直连的实时推送照旧走发布路径。
  - **rev.7（M4）：心跳在 Host 链路上只按 `thread_hosts` 选对端**，即 `threadHosts.hostsOf(threadId)`（缓存，未命中读一次表，`store/thread-hosts.ts` 66–86 行），不再并入 `registry`、`meta.from.host`、`parentHost`（今天 `fanOutToChildren` 的并集，`daemon.ts` 约 6304–6327 行）。阶段 2 删掉 `registry` 查找（§6），心跳是尽力而为的 live-only 事件，丢一个无害；与落盘事件用同一份相关性，也就不会出现「心跳送到了、日志不送」的对端。`fanoutStats` 随之删除（§6）。

### 3.3 持久的相关性 `thread_hosts`（关 v14 §9 #2；I5、I6、I7、R1；rev.2：I1、MINOR 5、MINOR 6）

```sql
CREATE TABLE thread_hosts (thread_id TEXT NOT NULL, host TEXT NOT NULL, since INTEGER NOT NULL,
  PRIMARY KEY (thread_id, host)) WITHOUT ROWID;
-- rev.7：不建 thread_hosts_host_since 索引（原计划在 schema v6 建），见下
```

- **索引 `thread_hosts_host_since` 属于阶段 2**（阶段 1 实现后改，§18 #15）：它只服务页扫描的 `prior` 查找（§4.4、§4.5），阶段 1 没有任何读者，却让每一行 `thread_hosts` 多写一棵 B 树（480 单录制里约占全部页数的 1%）。所以 schema v5 只建表，索引由 schema v6 建（§3.7），对已有的行一次建好。
  - **rev.7：v6 也不建它。** rev.7 的页扫描用一条语句为每一行算出 `since`（§4.4，I7）。加入事件就是 `rowid = since` 的那一行，与它同在一个 Thread，所以 `since ∈ (after, upTo]` 的加入点就是扫描中 `since = rowid` 的行，扫描本身就找到它们，不再需要按 `(host, since)` 查。这个索引因此在阶段 2 也没有读者，不建，省下它约 1% 的写入页数。

- **只由 Root 写**，在让该 Host 变得相关的那个事件的**同一个事务**里，`INSERT OR IGNORE`。`since` = 那个事件在 Root 上的 rowid。
  - **曾经作为子 Host 运行过的 Host 当上 Root**（rev.4，I-B）：它作为子 Host 期间写的事件没有 `thread_hosts` 行，当上 Root 以后扇出和阶段 2 的 `relevant` 会漏掉这些 Thread 的参与者。做法是一个 kv 标志 `threadHostsComplete`：
    - schema v5 的回填（§3.6）完成时，在同一个事务里设为 `true`。
    - 守护进程以子 Host 模式启动时，标志为 `true` 就把它删掉（这次运行的第一次写之前；标志已不在就不写）。
    - 守护进程以 Root 模式启动、在 `armLog()` 之前，标志不在就在一个 `BEGIN IMMEDIATE` 里重跑 §3.3 的回填（`INSERT OR IGNORE`，已有的行不动），并在同一个事务里设回 `true`。
    - 为什么不选「每个 Host 都写 `thread_hosts`」：子 Host 的每个相关事件都会多写一行（每个 `(Thread, 非本机 Host)` 一次），在子 Host 的提交路径上持续付页数，而这些行在子 Host 上从不被读。标志的稳态代价是零：模式不变时启动只读一次 kv，切换模式才重跑一次回填。回填是 v5 那一步的同一段代码，不多一条路径。
    - 子 Host 期间留下的旧 `thread_hosts` 行（例如它更早做过 Root）不删：它们记的是当时真实的相关性，多出来的行只会让扇出多送，不会少送；`deleteThreads` 在任何模式下都删它们。
- **写入时机**：
  - `order.created` / `order.replaced`：写创建者 Host。
  - 任何带指派的事件（`eventAssignments`）：写每个指派的 `targetHostId`。
  - 任何事件，所在 Thread 有父 Order（`threads.parent_thread_id`/`parent_order_id`）：写父 Order 所在的 Host（I6）。rev.2（MINOR 6）：不再是「第一次解析出 `linkedParent` 时」，因为那只在每个进程里成立；改为每个事件都确保这一行，缓存命中时不发语句，回填覆盖升级前的 Thread。
  - 任何事件：写它的 `origin_host`。
  - **不写本机**（rev.2，MINOR 5）：host 是 Root 自己（名字或 hostId）时跳过。Root 起源的事件占多数，这一条省掉大部分写入。
- **键的规范化**：写入和回填都经 `host_identities` 规范成 hostId；查不到绑定时存名字。相关性判断同时匹配对端的名字和 hostId（I5）。rev.2（MINOR 5）：「是否已有这一行」的检查同样查**两个键**，否则同一 Host 先按名字、绑定后按 hostId 会写两行。
- **缓存**：内存 LRU，上限 4096 个 Thread。缓存未命中时读一次 `thread_hosts`。
  - 写入先查「缓存 ∪ 本事务行表里的新增项」，命中就不发语句。
  - 新增项只在提交钩子第一步并入缓存，回滚随行表丢弃（I7、R1）。
  - **事务内的未命中**（rev.2，I1，N25）：在打开的事务里读到的 `thread_hosts` 包含本事务尚未提交的行，**不得直接填进缓存**。读到的结果作为一个填充项记进行表，提交钩子按顺序应用，回滚时随行表丢弃。事务外的未命中直接填缓存。`deleteThreads` 的缓存清除同样作为失效项记进行表，顺序在它之前的填充之后。
- **阶段 1 就用上它**：Root 实时扇出（`fanOutToChildren`）改读这个缓存。这一步在协议 4 下就修掉了 v14 §9 #2：Root 重启后、Agent 注册之前也能送达。
  - rev.3（MINOR 9）：今天的扇出按 `registry` 找每个指派目标**当前**所在的 Host（`daemon.ts` 约 6073–6081 行），所以 Agent 换了 Host 以后，新 Host 仍然收到。`thread_hosts` 只记指派时的 Host，看不到换 Host。阶段 1 选择**扇出取并集**：`thread_hosts` ∪ 按 `registry` 查到的目标当前 Host。并集不多写任何东西，换 Host 的行为与今天相同；`registry` 为空时（Root 刚重启）由 `thread_hosts` 兜底。
  - **rev.5：Agent 不再换 Host，`registry` 查找仍留在并集里，理由改了。**
    - `b2a259b` 之后，`register()` 只在本机存过该 ID 的证明、且请求带来的证明与它相同时才恢复它（`daemon.ts` 约 1491–1497 行 `priorProof`、`resumableProof`）。否则签发一个新 ID，并在结果里带 `resumeRefused: "not_issued_here"`（约 1563–1565 行），客户端立即改用新 ID。所以一个 Agent ID 只在一个 Host 上出现，`registry` 里它的 `host` 就是签发它的 Host。指派的 `targetHostId` 由同一个 Host 算出（`assignmentTargetHostId(rec.host)`，约 4249 行），所以对有指派的目标，`registry` 查到的 Host 与 `thread_hosts` 里的 Host 相同。
      - **rev.6（M-a）：这只在每个 Host 都运行 `b2a259b` 以后才成立。** 没升级的子 Host 仍会凭证明接管别处签发的 ID，Root 的 `registry/sync` 和 `Methods.registryUpsert` 照收它的记录（`daemon.ts` 约 6388–6390、6447–6452 行），`registry` 里这个 ID 的 `host` 就变成接管者。阶段 1 保留 `registry` 查找，混跑期间照今天的方式送到接管者，不受影响；阶段 2 是协议 5，旧版 Host 连不上（`protocol_mismatch`，约 1288、1368 行），前提随之成立。
    - 「换 Host」这个理由因此不成立。并且换 Host 在今天也不会让新 Host 去做这个 Thread 的工作：提交指派和 relay 投递都要求 `targetHostId` 等于目标当前的 Host，否则 `fail-target` 或 `relayFailure`（约 4389、4440 行）。
    - **仍然保留它**，因为 `thread_hosts` 在两种情形下没有这个目标的行，而 `registry` 有：
      1. **路由之后、指派之前**：`meta.targets` 来自路由决定，`order.routed`（约 3622 行）先于各目标的 `order.assigned`（约 4393 行）提交。这段时间里的事件（至少 `order.routed` 本身），按 `thread_hosts` 送不到目标的 Host；今天按 `registry` 送得到。阶段 1 没有 `prior`，少送的行只能等拉补，比今天差。
      2. **`thread_hosts` 缺行**：升级前的指派如果没有 `event_assignments` 行、或它的 JSON 里没有 `targetHostId`，回填（§3.3 的第二个来源）就写不出这一行。
    - 代价：一次内存查找，不发语句。按 `Peer` 去重（见下）以后，它与 `thread_hosts` 指向同一个 Host 时不多送。
    - 阶段 2 照旧不用 `registry`（§6）。情形 1 由 `prior` 覆盖：`order.assigned` 写 `thread_hosts` 时 `since` 落在帧或页的区间里，加入点之前的行（包括 `order.routed`）随 `prior` 送达（§4.5）。情形 2 由 N21 和迁移测试覆盖，与 `meta.from.host`、`parentHost` 相同（rev.4，I-B）。
    - 为了让阶段 2 的这个判断有数据可依，阶段 1 加一个内存计数器 `fanout.registry_only`：`registry` 带来、而缓存与行表里都没有的 `Peer`，每次加 1，在 `/api/health` 可见。只有情形 1 应当让它增长。
    - **rev.6（M-a）：再加一个计数器 `fanout.registry_assigned_no_row`**，只在「目标在这个 Thread 里已经有指派，而 `thread_hosts` 没有它的 Host 的行」时加 1。`fanout.registry_only` 在情形 1 里本来就会增长，情形 2 和混跑期间的接管（上面）混在里面看不出来；新计数器把它们分开，非零就说明回填或写入规则有漏洞，要在阶段 2 之前补上。「已有指派」只在 `registry_only` 命中时才判断，这条路径本来就少，判断用 Root 已有的指派记录，不在常见路径上多发语句。
  - rev.4（I-B）：并集里还要保留今天扇出的另外两个来源，`meta.from.host` 和参数 `parentHost`（`daemon.ts` 约 6074–6077 行）。两者都已经在内存里，不多发语句。完整的并集是：**缓存 ∪ 本事务行表里的新增项与填充项 ∪ `registry` 查到的目标当前 Host ∪ `meta.from.host` ∪ `parentHost`**，再去掉本机。
    - 原因：`thread_hosts` 的写入规则和回填也覆盖这两个来源（创建者是创建事件的 `origin_host`，父 Order 的 Host 有单独一条规则），但它只覆盖规则写到的地方：规则在某条写路径上漏了一个来源，`thread_hosts` 就少一行，而 rev.3 的扇出会因此比今天少送。保留这两个内存来源，阶段 1 的扇出在任何情形下都不少于今天的扇出。阶段 2 不能用内存来源（§12 #5），所以写入规则的完整性由 N21 和迁移测试覆盖。
  - **按 `Peer` 对象去重**（rev.4，MINOR 5）：`thread_hosts` 存的是 hostId（查不到绑定时才是名字），而 `registry` 的 `host`、`meta.from.host` 和 `this.children` 的键都是名字（`daemon.ts` 约 6082、6359 行）。按字符串去重会让同一个子 Host 以两个键各出现一次、收到两份。所以扇出把每个键解析成 `Peer`：名字查 `this.children`，hostId 查一张随 `children` 一起维护的 `childByHostId` 表（TLS 子 Host 注册时写入、断开时删除）；结果放进 `Set<Peer>`，跳过 `from` 和已关闭的 `Peer`。去掉本机同样按两个键（名字和 hostId）。
    - **断开时的删除要有条件**（rev.5，M-2）：只在 `childByHostId.get(id) === peer` 时删，与 `children` 的删除相同（`daemon.ts` 约 1428 行 `this.children.get(host) === peer`）。否则同一子 Host 重连时，新连接先注册、旧连接后关闭，旧连接的关闭路径会把新连接的项删掉，之后按 hostId 解析的扇出找不到这个子 Host。
    - **`replicationHints` 按 `peer.meta.host` 记**（rev.5，M-3）：今天扇出用遍历的字符串 `h` 作键（约 6088–6090 行），而 `sendReplicationHints` 用这个键查 `this.children.get(host)`（约 6097–6099 行）。改成按 `Peer` 遍历以后，键必须取 `peer.meta.host`（名字），不能取解析前的那个字符串：它可能是 `thread_hosts` 里的 hostId，按它查 `children` 查不到，提示就不再发出，子 Host 下一个周期不会去比这个 Thread。也可以直接按 `Peer` 作键；两种都行，阶段 2 整个删掉提示（§6）。
  - 不选「换 Host 时更新 `thread_hosts`」：换 Host 在 Root 上只是内存 `registry` 的变化，没有落盘的事件；在事件事务之外写 `thread_hosts`，`since` 就没有对应的日志位置。阶段 2 不能用 `registry`（帧与页必须由持久数据选出），这个问题留作 §12 #5。（rev.5：Agent ID 绑定签发它的 Host 以后，换 Host 不再发生，§12 #5 关闭。）
  - rev.2（I1）：扇出在 `publishRecordedEvent` 里运行，而它在 `store.group` 返回之后、组的 `COMMIT`（微任务）之前，所以它读的必须是「缓存 ∪ 本事务行表里的新增项与填充项」。扇出产生的帧由闸门扣到 `COMMIT` 之后，这一点不变。
- **回填**：放在 schema v5 这一级里（§3.6），不做成启动时按 kv 判断的一次性修复。这正是 Round 98/99 留下的「一次性修复收进迁移阶梯」。
  - 来源有三个：`origin_seq_max` 的 `(thread_id, origin_host)`；`event_assignments` 关联到的事件，解析 JSON 取 `targetHostId`；有父 Order 的 Thread，取父 Thread 里该 Order 的创建事件的 `eventHostId ?? host`（rev.2，MINOR 6）。
  - **rev.7（I4）**：schema v6 删掉 `origin_seq_max`（§3.7）。v5 的回填在 v6 之前执行，不受影响；但 Root 启动时按 `threadHostsComplete` 重跑的回填（I-B，今天的代码在 `store.ts` 约 562 行读 `origin_seq_max`）在 v6 之后改读 `SELECT DISTINCT thread_id, origin_host FROM events WHERE origin_host IS NOT NULL AND origin_seq IS NOT NULL`。谓词与部分唯一索引 `events_thread_origin_seq`（`store.ts` 918 行）相同，所以走覆盖索引，覆盖的行也与 `origin_seq_max` 相同（触发器同样跳过两列为 NULL 的行，`store.ts` 102–104 行）。它只在模式切换后的那次启动执行一次。
  - 回填同样跳过本机。回填的行 `since = 0`。子 Host 上也跑这一步，产生的行无害，但不会被读。
  - rev.4（MINOR 4）：「本机」由守护进程传给 `Store`（§3.6），回填按名字和 hostId 两个键跳过。
- **删除**：`deleteThreads` 在同一个事务里删掉 `thread_hosts` 行（rev.9：以及 `thread_repairs` 行，§4.5），并清掉对应的缓存（M6，经行表，见上）。

### 3.4 应用结果分类与 `seen`（关 C2；I1、I2；rev.2：I3、I5、I6、MINOR 9；rev.3：I4、I6、MINOR 1、2、8）

`recordEvent`（经 `writeRecordedEvent`）对 Host 链路的调用返回明确结果，不再静默 `return`：

| 结果 | 含义 | 推进位置 | 进 `seen` |
| --- | --- | --- | --- |
| `stored` | 写进 `events` | 是 | 是（提交后，Round 93 规则不变） |
| `staged` | 写进 `pending_events`（TLS 证据未到；ADR-0009） | 是 | 否 |
| `consumed` | 确定性的合法跳过：已持有、关闭后不允许、`prepareEventDisposition` 判为 skip、缺证据的心跳 | 是 | 已持有的才进 |
| `rejected(code)` | 确定性的拒绝，计入健康指标 `replication.skipped{code}` | 是 | **否** |
| 抛出 | 可重试（分类见下表） | 否 | 否（Round 93 回滚时已删） |

**错误分类**（rev.2，I3，N27）。原则：确定性的校验失败越过；只有「下一次可能成功」的失败才重试；存储层与停机永远不被当作毒事件越过。

| 类别 | 例子 | 结果 | 毒事件越过 |
| --- | --- | --- | --- |
| 校验失败的 `RpcError` | `bad_identity`、`bad_assignment`、`bad_request`（`daemon.ts` 约 5552–5792 行）；`not_found`、`conflict` 只在表驱动测试证明从这条路径可达时列入 | `rejected(code)` | 不适用 |
| 确定性的存储冲突（rev.3 新增，类型化） | `assignment ID conflict`（`store.ts` 约 1331 行）→ `rejected(assignment_conflict)`；`event ID conflict`（约 1338 行）与 `pending event id conflict` → `rejected(event_conflict)`；`PendingEvents.validate` 的「缺 `eventHostId`」「缺 authority id」（`store/pending.ts` 45–46 行）→ `rejected(pending_invalid)` | `rejected(code)` | 不适用 |
| 缺证据（返回值，不是抛出） | `missingAssignmentEvidence`、`missingClarificationEvidence` 返回的缺项 | `staged` | 不适用 |
| 存储与停机 | `SQLITE_BUSY`、`SQLITE_IOERR*`、`stopped` | 重试，健康告警 `replication.stalled{peer}` | 永不 |
| 接线不变量（rev.3 新增，类型化 `InvariantError`） | `publication inside an open transaction`（`daemon.ts` 约 5892 行）、`log_not_open`（§3.1） | 重试，健康告警 `replication.stalled{peer}` | 永不：错在本机代码，不在事件，越过就是丢事件 |
| `pending_full` | 暂存表满（`store/pending.ts` 62 行，上限 5000） | 见下文 | 永不 |
| 其他异常 | `TypeError`、未分类的 `Error`、**未分类的 `RpcError`**（rev.3） | 重试 | 同一 eventId 连续 5 次后越过（§4.6） |

rev.3（MINOR 2）对上表的修正：

- **从表里删掉的 code**：`stale_order`、`unknown_parent`、`daemon_draining`、`thread_busy`、`unavailable` 都不能从 `writeRecordedEvent` 抛出。它们出自创建 Order 的路径（`daemon.ts` 约 3277–3294 行）和启动路径（约 385 行）。rev.2 的「暂时性 `RpcError`」一行因此删除。
- **`closed` 不得进拒绝列表**：`Peer.request`（`peer.ts` 63 行）和 `Peer.closed()`（148–155 行）用它拒绝连接断开时所有在途的请求。它是链路失败，不是应用结果：页请求因 `closed` 失败时位置不动，重连后重来。
- **未分类的 `RpcError` 默认重试**，之后按毒事件越过，而不是直接拒绝。新 code 只有经表驱动测试归类后，才进「校验失败」一行。

- **例子**：TLS 子 Host 起源的 `subthread.closed` 总会被 Root 拒绝（`daemon.ts` 约 5657–5661 行，`bad_identity`）。按旧的「异常都重试」，每一条都会让链路停约 10 s；按本表它立即是 `rejected(bad_identity)`。
- **`stopped`**（rev.2）：今天返回 `skipped`。改为对 Host 链路的调用抛出可重试的 `Stopped`；本地调用仍按跳过处理。
- **抛出点改造**：路径上今天抛普通 `Error` 的确定性失败要改成类型化错误，否则会被当成「其他异常」：`pending event id conflict` → `rejected(event_conflict)`；`pending event journal is full` → `PendingFull`。
- **表驱动测试**：枚举 `writeRecordedEvent` 可达的全部抛出点（`RpcError` 的 code 与类型化错误），每个都必须落在上表的某一类。在这条路径上新加一个 code 而不分类，测试就失败。
- **`pending_full`**（rev.2，关闭 v16 §12 #2）：
  - 子 → Root（Root 是接收方）：重试，**不**按毒事件越过，链路停在这里，直到暂存表排空。只有 TLS 链路暂存；TLS 子 Host 只送本机起源的行，它自己起源的证据按日志顺序早已应用，所以被暂存事件等的证据只会经 Root 自己或别的子 Host 的链路到达，不会和这条停住的链路互相等待（§11）。
  - Root → 子（子 Host 是接收方）：`rejected(pending_full)`，计数并越过。
  - 两个方向都在 `/api/health` 告警 `replication.pending_full`。暂存表永不驱逐。
- **已持有事件的重送无副作用**（rev.2，I6，N22）：身份校验和 `seen` 检查之后、`noteHostSeen` 之前，先用 `store.replication.holds(eventId)`（一条 `events` 主键读）检查。持有就返回 `consumed` 并记进 `seen`：不写任何东西，不更新 meta，不发布。
  - **rev.7（M1）：阶段 2 把 `holds` 挪到身份校验之前。** 今天的顺序是 `safeParse` → 身份校验 → `stopped` → `seen` → `holds`（`daemon.ts` 约 5951–5972 行）。阶段 2 改为 `safeParse` → `stopped` → `seen` → `holds` → 身份校验。已持有的事件不写、不改 meta、不发布，所以不经身份校验就 `consumed` 是安全的。否则 Root 早已持有、而身份字段与当前链路不符的行（例如明文转 TLS 之前以名字为 origin 写下的行），每次引导都会被计成 `rejected(bad_identity)`。页上的批量 `holds`（§4.6，I6）同样在身份校验之前。
  - rev.3（MINOR 1）更正：`holds` **已经存在**（Round 97，`store/replication.ts` 79 行，拉补路径在 `replication.ts` 198 行用它），阶段 1 只是把它挪到 `writeRecordedEvent` 的入口。代价是每个不在 `seen` 里的收到事件多一次主键读，没有写；`perf-p99` 量它。
- **`origin_seq` 冲突**（rev.2，I5）：`(thread_id, origin_host, origin_seq)` 唯一索引冲突、且已有行的 `event_id` 不同，说明某一端断电后重用了序号（§1(g)）。这一行照样存，`origin_seq` 写 NULL（部分唯一索引不覆盖 NULL），计数 `replication.origin_seq_reused`，结果是 `stored`。同一 `event_id` 的冲突就是已持有，由上一条的 `holds` 先挡住。
  - rev.3（I4）：**存储的 JSON 里同时去掉 `originSeq`**，与写 NULL 的列在同一条 `INSERT` 里。今天 `store.ts` 约 1346–1351 行在插入之前就把 `env.originHost`/`env.originSeq` 盖进信封并编码成 `storedJson`，所以冲突路径要用去掉 `originSeq` 的信封重新编码一次再插。否则列与 JSON 不一致：镜像、导出和以后的 `importPage` 会按 JSON 把序号带回来。
  - rev.4（MINOR 3）：**内存里的信封和缓存的编码也去掉序号**。今天插入之前就 `env.originHost = origin; env.originSeq = originSeq`（`store.ts` 约 1345–1348 行），提交后 `rememberEncoding(env, storedJson)`（约 1364 行）把编码缓存下来，扇出的 `publishedJson(env)` 用的就是它。冲突路径如果只改存储的 JSON，内存信封和缓存编码仍带着那个重用的序号，阶段 1 的扇出（协议 4）就把它推给子 Host。所以冲突路径在重插之前 `delete env.originSeq`，并用重新编码的 JSON 调 `rememberEncoding`。
  - 冲突的检测不加预读：普通插入撞上唯一索引时，SQLite 只回滚这一条语句（默认 `ABORT`），然后按上面重插一次。常见路径不多发语句。
  - **接收方按条目原样存 `originSeq`，NULL 也照存**（rev.3，I4）：发送方存过 NULL 的行，送出的条目 `originSeq` 就是 NULL，接收方不得为它另分一个序号。
  - **`nextOriginSeq` 只为 `origin == 本机` 调用**。今天 `reuseSeq ?? this.nextOriginSeq(threadId, origin)` 在收到的事件没带序号时，会以别人的 origin 分出一个本机编的序号；阶段 1 把它改为：origin 不是本机时，序号就是收到的值（可能是 NULL）。
- **孤儿与 `seen`**（rev.2，MINOR 9）：Round 100 的 `orphanEvents` 集合（§1(a)）在阶段 1 删除，换成更直接的规则：**非创建事件在 Thread 存在之前不进 `seen`**。也就是 `rememberEvent` 挪到 meta 检查之后；Thread 不存在时：
  - 先查墓碑（rev.3，I6）：Thread 有墓碑、且事件满足 §3.5 的拒绝条件，就是 `rejected(tombstoned)`，**不暂存**。否则一个被删 Thread 的旧回复会在 `pending_events` 里等一个永远不会再来的创建。
  - TLS 链路：按 ADR-0009 暂存（`staged`）。
  - 明文链路：`rejected(orphan)`。
  - **rev.8（阶段 2）**：`fromRoot` 与 `fromChildPlain` 链路上，孤儿改为新结果 `orphan`：不写、不暂存、不进 `seen`，接收方的位置停在它之前，先取回 Thread 的历史再重请求（§4.5）。只有 `fromChildTls`（Root 从 TLS 子 Host 收）仍按上面暂存。
  - 不变量：`seen` 里只有 `stored` 或已持有的事件（§5 N9）。直连收到的孤儿事件同样不进 `seen`，它之后会经日志送达。
  - 代价：同一孤儿事件经别的链路再到达时，会再做一次 meta 查找和一次拒绝计数，而不是被 `seen` 挡住。这条路径很少走。`fa529d1` 的测试 `orphan-event-redelivery.test.ts` 保留，行为不变。
- `reason` 的其余白名单（v16）：`tombstoned`（§3.5）；`orphan_expired`：Thread 未知，且事件早于本机保留期视界（§3.5）；rowid 冲突不在其中，它走 fail-stop（R11）。
- 证据未到的 `bad_identity` 改为暂存，不再算拒绝（I1）。
- `stagePendingEvent` 是组内 savepoint，暂存与事件同提交（M7）。
- **`pending_events` 会过期**（rev.3，I6；rev.4 改，I-A）：rev.2 的暂存表永不驱逐，一个永远等不到证据的暂存行会一直占着 5000 的上限。
  - **按本机的暂存时间过期**（rev.4）。rev.3 按 `at` 过期，而 `at` 是起源 Host 的时间：一个很早的事件（例如引导时从对端分页送来的旧回复）刚暂存几秒，下一次扫描就把它删掉。协议 4 在 `staged` 时已经越过它，丢失是永久的。
  - schema v5 给 `pending_events` 加一列 `staged_at INTEGER`：第一次暂存时取本机 `now`；`stage` 的刷新路径（同一事件再次暂存，只改 `missing_authority`，`store/pending.ts` 约 56 行）不改它。v5 之前就在表里的行，迁移时 `staged_at` 取迁移时刻，等于从升级开始重新计时。
  - **rev.5（M-4）：过期条件统一为 `staged_at < now − min(7 d, retention)`**，保留期关闭时 `retention` 当作无穷大，即 7 天。rev.4 在保留期开启时按 `staged_at < horizon` 删，保留期设成 90 天时，一个等不到证据的暂存行要占 90 天上限，比保留期关闭时（7 天）还久，而 5000 行的上限是所有 Thread 共用的。改为两种配置下都至多 7 天。下面两条只说明由谁执行这条 `DELETE`。
  - 保留期开启时：保留期扫描执行上面的删除（rev.4 写的是 `staged_at < horizon`，rev.5 改为上式）。起源时间 `at < horizon` 只留在它原来该在的地方：接收方准入时的 `orphan_expired` 规则（§3.5），在暂存**之前**判断，不再用来驱逐已经暂存的行。
  - 保留期关闭时：删掉 `staged_at` 早于 7 天的暂存行（与上式在 `retention` 为无穷大时相同）。`Retention.start` 在 `retentionDays` 未设置时直接返回（`services/retention.ts` 约 46–47 行），所以这一步**不能挂在保留期扫描上**：它是一个单独的每日定时器（启动后 60 s 第一次，之后每 24 h，`unref`），只在保留期关闭时启用，只做这一条 `DELETE`。保留期开启时由保留期扫描做，不另开定时器。
  - 扫描不加索引：表上限 5000 行，每天一次全表扫描比一个随每次暂存都要维护的索引便宜。
  - 删除之后调用 `pending.invalidate()`，让 `empty` 缓存重新判断（`store/pending.ts` 约 27 行；删除之后表可能空了，而缓存的 `false` 会让之后每个事件多两次查询）。
  - 每删一行计数 `replication.pending_expired`，在 `/api/health` 可见。这些事件的位置早已推进（`staged`），过期就是确定地丢掉，计数让它可见。
- **提交之后的失败只记日志，不重试**（rev.3，MINOR 8）：`stored` 的事件在 `COMMIT` 之后还有几步：发布（`publishRecordedEvent`）、`acceptAgentFinal`、依赖事件的重放（暂存行的证据到了以后）。它们抛出时只记日志和计数，位置照常推进，不按可重试失败处理。原因：重试会从同一个位置再送这个事件，`holds` 命中，结果是 `consumed`，这几步仍然不会再执行，依赖事件反而被跳过。要补的是这几步自身的幂等重放（今天启动时的恢复路径），不是重送事件。

### 3.5 墓碑与保留期视界（关 R3；rev.2：C1、MINOR 7、关闭 v16 §12 #3；rev.3：I1、S2-C2、MINOR 6）

**墓碑记的是删除那一刻的位置，不是 Thread id**（rev.2，C1，N26）。v16 原文「墓碑 Thread 的任何事件一律拒绝」会挡掉删除之后的合法事件：Thread 在 Root 上被裁剪（按 Host 的保留期，或手工删除）以后，一个 follow-up 可以重建它，今天这样能工作（§1(f)）。

```sql
CREATE TABLE deleted_threads (thread_id TEXT NOT NULL, origin_host TEXT NOT NULL,
  max_seq INTEGER NOT NULL, deleted_at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, origin_host)) WITHOUT ROWID;
```

- **写入**：`deleteThreads` 在同一个事务里、删 `origin_seq_max` **之前**，把这个 Thread 每个 origin 的 `MAX(max_seq, applied)` 快照进来；另写一行 `origin_host = ''` 只承载 `deleted_at`（没有任何 origin 行的 Thread 也有墓碑）。再次删除时 `max_seq` 取较大值，`deleted_at` 取新值。
- **判定**（rev.3 改，I1：按时间门控）。收到的事件所在 Thread 有墓碑时，**只有同时满足下面两条才 `rejected(tombstoned)`**：
  1. `env.at ≤ deleted_at`；
  2. 事件不带 `originSeq`，**或**快照里没有它的 origin，**或** `originSeq ≤ snapshot[originHost]`。

  其余事件照常存，并按常规规则重建 Thread（非创建事件仍按 §3.4 的孤儿规则处理）。
  - rev.2 的判定只看序号（快照里没有的 origin 当 0）。第四次评审指出它在三种情形下仍然误拒删除之后的合法事件：
    - **阶段 1 期间新旧版本混跑**：旧版本的子 Host 删掉 Thread 时没有墓碑和序号下限，重建以后从 `origin_seq = 1` 开始，被持有墓碑的新版本 Root 拒绝。
    - **墓碑在重建之前过期**：本机按视界裁掉了墓碑，重建后序号从 1 开始，而对端的墓碑还在。
    - **WAL 尾丢失**：丢掉的那部分包括墓碑或序号下限，重建后序号回落，落到对端快照之下。
  - 这三种情形里，重建后的事件都写于删除之后，`env.at > deleted_at`，第 1 条就让它们通过。删除时已存在的事件 `at ≤ deleted_at`，序号又在快照之内，照旧被拒。
  - **保留序号下限**：下一条的 `nextOriginSeq` 下限不变。它让本机重建后的序号不与仍持有旧行的对端（例如从没删过这个 Thread 的 Host）在 `(thread, origin, origin_seq)` 上冲突，否则那些行会走 §3.4 的 NULL 序号路径。
  - **不加 `self_floor`**（第四次评审讨论过的「本机序号下限永不随视界裁剪」）：时间门控已经让重建后的事件通过，不再需要它。
  - **时钟的影响**（§11）：判定比较的是事件起源 Host 的时钟（`env.at`）和本机的删除时间。起源 Host 的时钟慢于本机，并且慢得超过「删除到重建」的间隔时，仍会误拒；快得超过「事件到删除」的间隔时，删除前的旧事件会被放进来，让 Thread 短暂复活，下一次保留期扫描再删掉。
- **`prior` 不查墓碑**（rev.3，MINOR 6）：`prior`（§4.5）是发送方明确送来的「这个 Thread 加入点之前的历史」。一个 Host 删过某个 Thread，之后又被重新指派进来（重新加入），`prior` 里的行都早于删除，按上面的判定会全部被拒，重新加入的 Host 就拿不到历史。所以 `prior` 里的行跳过墓碑判定，照常存；Thread 因此重建，这正是重新加入要的结果。`entries` 里的行照常判定。
  - **rev.7（I3）收窄：`prior` 照常查墓碑，除非加入事件本身通过时间门控。** rev.3 的「一律不查」让每次引导都部分复活被删的 Thread：从位置 0 引导时，每个 `since > 0` 的加入点都在区间里，都带 `prior`，而这些加入点大多早于接收方的删除。做法：
    - 发送方在每个 `prior` 块里带上加入事件（`rowid = since` 的那一行）的 `at`：`prior: [{ threadId, joinAt, entries }]`。帧的情形取自行表（加入事件就在本次提交里）；页的情形取自扫描行（`since` 落在 `(after, upTo]`，那一行就在这一页扫过的行里，§4.4）。不多发语句。
    - 接收方：Thread 有墓碑、且 `joinAt ≤ deleted_at` 时，`prior` 的行按上面的判定逐条判（删除前的行被拒，不复活）；`joinAt > deleted_at`（删除之后才重新加入）时跳过判定，照常存，保留 rev.3 要的重新加入。没有墓碑时照常存。
    - 孤儿修复的 `log/prior`（rev.8，§4.5）只由通过时间门控的孤儿、或没有墓碑的 Thread 的孤儿触发，所以它取回的历史一律跳过判定。时钟偏差的后果见 §11（M-9）。
- **重建后本机的序号从快照之上开始**（rev.2 补充，评审没有提）：`deleteThreads` 删掉了这个 Thread 的 `events`，`nextOriginSeq` 的 `MAX + 1` 会回到 1，而 1 ≤ 快照，重建后本机写的事件会被所有持有墓碑的对端拒绝。所以 `nextOriginSeq`（以及 `importPage` 里的同一逻辑）在 `MAX` 为 0、且这个 Thread 有墓碑时，从 `snapshot[self] + 1` 开始。每个 `(Thread, origin)` 只在第一次追加时多一次主键读。
- **重建时用墓碑给 `origin_seq_max` 播种**（rev.4，C1；rev.5 收窄为只播本机 origin，C-1；rev.6 挪到 `nextOriginSeq`，M-d）。
  - 问题：上一条的下限让重建者 R 的第一行是 `origin_seq = k + 1`（`k = snapshot[R]`）。插入触发器只在 `origin_seq = 1` 时把 `applied` 设为 1（`store.ts` 约 59–67 行 `EVENTS_TOTALS_AI`），所以 `origin_seq_max` 变成 `(max_seq = k + 1, applied = 0)`，`lag()` 永远报告它。rev.3 又禁止对墓碑 Thread 调 `advance`，没有任何东西能把 `applied` 推上去。协议 4 下的拉补循环每 2 s 对每个子 Host 重拉一次（`pullLagged`、Root 的 `pullFromChildren`），永远如此，而且在 Root 的主线程上。持有墓碑的对端收到 R 的 `k + 1` 时情况相同；重建以后被判为 `tombstoned` 的删除前旧行也一样，它们的位置没有人越过。
  - 做法（**rev.6，M-d**）：**与上一条的序号下限在同一处、同一个判断里执行**：`nextOriginSeq`（以及 `importPage` 里的同一逻辑）算出本机 origin 的 `MAX` 为 0、且这个 Thread 有墓碑时，读墓碑快照得到下限，同时在同一个单元里、插入事件之前执行下面的语句。rev.5 的位置是「有墓碑的 Thread 的第一次插入」（Thread 的 `lastSeq` 为 0），并且第一次插入的是远端事件时也播；rev.6 不再在远端事件的插入上播。两个原因：播种与下限出自同一行快照，放在一处就不会一个做了、另一个没做（例如两次插入之间墓碑被裁剪）；Thread 的第一行是远端事件时，本机第一行插入时 `lastSeq` 已不为 0，rev.5 的条件要靠「远端先播」兜住，而按本机 origin 的 `MAX` 判断不需要这个兜底。**rev.5（C-1）：只播本机 origin**，`?` 依次是 Thread id、本机名字、本机 hostId（与 §3.6 回填用的是同一对键；hostId 查不到绑定时两个参数都传名字）：

    ```sql
    INSERT INTO origin_seq_max(thread_id, origin_host, max_seq, applied)
      SELECT thread_id, origin_host, 0, max_seq FROM deleted_threads
      WHERE thread_id = ? AND origin_host IN (?, ?)
      ON CONFLICT(thread_id, origin_host) DO UPDATE SET applied = MAX(applied, excluded.applied);
    ```

    之后本机插入 `k + 1` 走触发器的冲突分支：`k + 1 = applied + 1`，且 `max_seq = 0 ≤ k + 1`，于是 `applied = max_seq = k + 1`，没有滞后。远端事件的插入不调用 `nextOriginSeq`（§3.4），所以不播种（rev.6）。
  - **为什么只播本机**（rev.5，C-1）。rev.4 用本机的快照给**每个** origin 播 `applied = snapshot[O]`，这等于断言「O 在这个 Thread 里的 `1..snapshot[O]` 本机都已到达或确定越过」。对远端 origin，这个断言不成立：
    - 远端重建者 O 可能从 1 重新编号：阶段 1 混跑期间的旧版子 Host 没有序号下限；O 的墓碑先于本机的过期（各 Host 保留期不同）；O 丢了 WAL 尾、连同墓碑一起丢了。前两种在正常运行中就会出现，只有第三种需要一次断电。
    - O 重建后的 `1..snapshot[O]` 是**新**事件（`at > deleted_at`，§3.5 的时间门控让它们通过）。被播成 `applied = snapshot[O]` 以后，`pullThread` 从 `applied` 开始拉（`replication.ts` 174 行），Root 的比对按 `MAX(max_seq, applied)` 算本机已到达的位置（`daemon.ts` 约 6409–6412 行的 `behind`，`store/replication.ts` 29 行 `reachedOf`；子 Host 的 `askAhead` 同样，`replication.ts` 104 行）。这些新事件的推送一旦丢了，没有任何路径会再去拉它们：**事件丢失**。
    - 本机 origin 不同：`nextOriginSeq` 的下限（上一条）与这次播种读的是**同一行**墓碑，本机重建后的序号一定从 `snapshot[self] + 1` 开始，`1..snapshot[self]` 不会再出现新事件。两者要么一起在（墓碑在），要么一起不在（墓碑过期或随 WAL 尾丢了，这时下限和播种都不发生，序号从 1 开始，触发器照常维护）。所以只有本机 origin 的播种是真话。
  - **远端 origin 不播种**（rev.5）：远端 O 重建后的第一行到达本机时，触发器按常规建行。
    - O 有序号下限（新版本、墓碑还在）：第一行是 `k + 1`，行是 `(max_seq = k + 1, applied = 0)`，`lag()` 报告它。这个滞后是**真实的**：本机确实不知道 O 在 `1..k` 上的情况。拉补从 0 向对端要 O 的行（rev.6，M-e 更正）：对端只有 `k + 1` 起的行时，这一页的 `advanced[O]` 就是页里 O 的最大序号，页路径的 `advance`（`replication.ts` 204 行）把 `applied` 推到它，`1..k` 一并越过；对端还持有删除前的旧行时，旧行在本机被判 `tombstoned`，同样由页路径推进。所以主要情形由 204 行了结；「填不上的洞就越过」的洞路径（218–219 行；rev.5 写的 216 行是 `7c9fe1e` 之前的行号）只在页取空时才用到。两处都按 §4.6 的条件「Thread 在本机存在」允许执行，滞后在一个拉补周期内了结。
    - O 从 1 重新编号：行从 `(1, 1)` 开始，与没有删除过的 Thread 一样；推送丢了，拉补照常从 `applied` 去补。
    - 对端是否也有墓碑、快照与本机是否相同，都不再影响结果：rev.4 在这里分了「对端快照 `k′ < k`」和「`k′ > k`」两种情形，后一种留下一个 `lag()` 看不到的洞（rev.4 的 §11 条目）。远端不播种以后，远端 origin 的位置只来自真实到达的行和拉补的越过，这个缺口随之消失，§11 的条目删除。
    - 代价：每个「有墓碑、被远端以序号下限重建」的 `(Thread, 远端 origin)`，在每个持有它的 Host 上多一个拉补周期。对端仍持有很多删除前旧行时，这个周期要拉不止一页，依赖 §1(i) 的修复。rev.4 的播种省下的正是这一个周期，换来的却是可能丢事件，按 #319 的优先级不划算：正确性在性能之前。
  - 删除前的旧行（`originSeq ≤ snapshot`、`at ≤ deleted_at`）被判 `tombstoned`：本机 origin 的这些位置已在播种的 `applied` 之内；远端 origin 的这些位置由上面的拉补推进。都不需要额外机制。
  - 代价：只在重建时多一条语句，不多读：快照是下限本来就要读的那一行（rev.6）。没有墓碑的 Thread 由内存表挡住，零语句。
  - **rev.7（I4）：播种只属于阶段 1。** schema v6 删掉 `origin_seq_max`（§3.7），播种语句（今天在 `store.ts` 约 1841–1843 行 `originSeqStart` 里）随之删除，`originSeqStart` 只剩序号下限。阶段 2 不需要它：滞后不再按 `(Thread, origin)` 计算（§4.9），重建后的 Thread 不会被报告为滞后，也没有拉补循环会为它重拉。上面整段关于播种与远端 origin 的论证，只对阶段 1（协议 4）成立。
  - **rev.7（I4）：v6 起墓碑快照取自 `events`。** 今天 `deleteThreads` 的快照读 `origin_seq_max` 的 `MAX(max_seq, applied)`（`store.ts` 约 2453–2455 行）。v6 改为同一事务里、删 `events` 之前 `SELECT origin_host, MAX(origin_seq) FROM events WHERE thread_id = ? AND origin_host IS NOT NULL AND origin_seq IS NOT NULL GROUP BY origin_host`，走 `events_thread_origin_seq` 索引，每个被删的 Thread 一次。差别：`applied` 可能超过本机持有的最高序号（拉补越过的位置），新快照不含这一段。少掉的只是「删除时本机从没持有过」的序号：这样的事件若 `at ≤ deleted_at`，快照里有该 origin 时它 `originSeq > 快照`，会通过并重建 Thread，由下一次保留期扫描再删（与 §11 的时钟条目同类）；快照里没有该 origin 时照旧被拒。序号下限只读本机 origin，本机 origin 的行都在本机，所以下限不变。
- **常见路径零语句**：守护进程在 `armLog()` 时把墓碑读进内存（rev.4，MINOR 4：不在 `Store` 构造函数里），`deleteThreads` 提交后加入、裁剪后移除。rev.5（M-5）：内存里存的是 `threadId → deleted_at`（`origin_host = ''` 那一行），不只是 Thread id。收到的事件 `env.at > deleted_at` 时，按时间门控的第 1 条它一定通过，**不读** `deleted_threads`；只有 `env.at ≤ deleted_at` 才读该 `(Thread, origin)` 的快照行（一次主键读）。重建后的 Thread 上，几乎所有事件都写于删除之后，所以墓碑命中也几乎不发语句。播种不另读，用下限读到的快照（见上，rev.6）。每项比 rev.4 多一个整数，表大小等于墓碑数（见下）。
- **保留期视界**：`horizon = now − retention.days`；保留期关闭时没有视界。
  - Thread 未知、事件 `at < horizon` 的**非创建**事件：`rejected(orphan_expired)`，**不暂存**。这条规则覆盖升级前被裁剪、没有墓碑的 Thread，所以 `pending_events` 不会被引导时的全量扫描挤满（R3 的本体）。
  - 创建事件不受视界限制。一个创建很早、但仍然活跃的 Thread 新加入时必须能建起来。
  - **rev.3 删除发送方的视界过滤**（S2-C2）。rev.2（MINOR 7）让接收方在 `log/page` 里带上 `horizon`，发送方跳过 `threads.last_activity < horizon` 的 Thread。这会丢掉接收方仍然需要的行：
    - 发送方的 `last_activity` 落后于已提交的事件：`scheduleMeta` 在 150 ms 后才写它（§1(h)）。
    - 而且它今天还会往回走：`daemon.ts` 约 6163 行 `lastActivityAt = env.at`（本轮正在改成取最大值，§1(h)）。
    - 所以一个刚有新事件的 Thread，在页扫描时可能看起来早于视界，整个被跳过，而它的行之后不会再出现在任何帧里。
    - rev.2 关于「帧不需要这个判断」的论证也就不成立：帧与页对同一行可能做出不同的选择。
  - 删掉以后，页的相关性与帧的相关性又由同一个函数决定，N5 按构造成立（§5 N5 的表述见 rev.3 的修正）。
  - **代价：升级前被接收方裁剪的 Thread 会短暂复活。** 协议 5 的第一次引导从位置 0 全量分页，会把这些 Thread 再送给接收方。接受这一点：
    - 复活的 Thread 的 `last_activity` 取它的事件时间的最大值（§1(h) 修好以后），仍然早于视界。
    - 下一次每日保留期扫描就把它再删掉，并按上面的规则写墓碑；之后再送来的旧事件由墓碑拒绝。
    - 复活只发生一次，在引导期间。
  - 如果以后必须阻止复活，判断要放在**接收方**：只有接收方知道自己的视界和自己删过什么。发送方的数据（`last_activity`）对接收方的视界没有可靠的意义。本文不做。
- **墓碑的保留**（关闭 v16 §12 #3）：保留期开启时，`deleted_at < horizon` 的墓碑随保留期扫描删掉；保留期关闭时墓碑永久保留，没有上限（每行几十字节，加内存集合里每个约 100 B）。墓碑过期以后，旧事件仍可能被送来：其中早于视界的非创建事件由接收方的 `orphan_expired` 规则挡住；创建事件会让 Thread 短暂复活，下一次保留期扫描再删掉（rev.3：不再有发送方的视界过滤）。

### 3.6 schema v5（迁移阶梯，阶段 1）

**只有持写租约的守护进程迁移到 v5**（rev.3，I3）。今天的阶梯由第一个打开库的进程执行，connector CLI（`cli/src/connector.ts` 170、184 行）也可能是它。v5 的回填不能这样做：如果新版 CLI 在旧版守护进程运行时把库迁到 v5，旧守护进程之后写的事件不维护 `thread_hosts`，新守护进程启动时看到 v5、不再回填，这些相关性就永远缺了。

- 选择（两个可选做法里的第一个）：`Store` 构造时带 `migrate` 选项，只有守护进程在拿到写租约以后传 `migrate: true`。CLI、connector 和 Supervisor 自带的 Store 传 `false`。它们只用 v4 就有的表（`principals` 等），所以在 v4 库上照常工作；将来某个非租约路径需要更新的表时，它应当报「先启动一次守护进程完成升级」，而不是自己迁移。
- **非租约 Store 仍然执行 v1–v4**（rev.4，MINOR 4）。rev.3 写的是 `migrate: false` 时「不执行阶梯，按原样打开」，这在新建的 home 上不成立：connector CLI 先于守护进程打开一个空库时，库里一张表都没有，CLI 自己就用不了。所以阶梯分两段：
  - v1–v4 由任何打开库的进程执行，与今天相同（同一个 `BEGIN IMMEDIATE`、拿锁后重读，`store.ts` 约 314–336 行）。非租约 Store 执行到 4 为止，`user_version` 停在 4。
  - v5 起只在 `migrate: true` 时执行。`seen > SCHEMA_VERSION` 的检查不变；新增「`migrate: false` 且 `seen` 在 `[4, SCHEMA_VERSION]` 之间」照常打开。
- **守护进程把本机身份传给 `Store`**（rev.4，MINOR 4）：v5 的回填要跳过本机（§3.3），而 `Store` 不知道本机是谁。`migrate: true` 时一并传本机名字 `host`（`daemon.ts` 约 576 行，构造 `Store` 之前就有）。本机 hostId 今天是在构造之后才从库里读的（约 594 行 `getHostIdentityByHost(host)`），所以 v5 这一步在自己的事务里用同一个查询解析它，而不是由守护进程传进来；查不到绑定时只按名字跳过，与 §3.3 的键规范化一致。
- **旧版 CLI 打开 v5 的库会报错**（rev.4，MINOR 4）：`seen > SCHEMA_VERSION` 时抛出（`store.ts` 约 320 行），报错信息要求安装相同或更新的 cafe。这是预期行为，不做兼容；README 的升级说明写明「升级守护进程后，同一台机器上的 CLI 和 connector 也要升级」。
- 不选「守护进程在租约之后从 rowid 水位续跑回填」：它同样正确，还能在中途崩溃后续跑，但多一个水位 kv 和一段续跑逻辑。v5 的回填在一个事务里完成，崩溃就整体回滚、下次重来，不需要续跑。
- 旧版守护进程打不开 v5 的库（`seen > SCHEMA_VERSION` 时抛出，`store.ts` 约 318 行），所以 v5 之后不会再有不维护 `thread_hosts` 的写者。

在同一个 `BEGIN IMMEDIATE` 里、拿到锁后重读：

- 建表：`thread_hosts`（不建 `thread_hosts_host_since` 索引，它属于 v6，§3.3），并完成回填（§3.3，三个来源，跳过本机）；kv `threadHostsComplete = true`（rev.4，I-B）。
- `pending_events` 加列 `staged_at INTEGER`，已有的行取迁移时刻（rev.4，I-A，§3.4）。
- 建表：`deleted_threads`（§3.5 的形状）。
- 建表：`log_epochs`（§3.1，rev.3，空表）。
- kv：`logId` 没有就生成。（rev.3：不再有 kv `logEpoch`，当前纪元是 `log_epochs` 里 `n` 最大的一行。）
- **不**删 kv `replicationDirty`、`backfill`（rev.2，I2）：阶段 1 仍是协议 4，启动时读它们（`daemon.ts` 约 779 行）、`markBackfill`/`saveBackfill` 写它们（约 4619–4626 行）。
- `PRAGMA user_version = 5`。

### 3.7 schema v6（迁移阶梯，阶段 2）

- ~~建索引：`thread_hosts_host_since ON thread_hosts(host, since)`（从 v5 挪来，阶段 1 没有读者，§3.3、§18 #15）。~~ **rev.7 删除**：页扫描自己找到加入点，索引没有读者（§3.3、§4.4）。
- 建表（rev.7 改）：

  ```sql
  CREATE TABLE log_received (peer TEXT NOT NULL, log_id TEXT NOT NULL, mode TEXT NOT NULL,
    epoch_n INTEGER, epoch_run TEXT, pos INTEGER NOT NULL, prior_cursor TEXT,
    own_origin INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (peer, log_id, mode)) WITHOUT ROWID;
  ```

  - rev.2：带纪元（C2）；rev.3：`prior_cursor`（MINOR 5，§4.5）。
  - rev.7：`mode ∈ fromRoot | fromChildTls | fromChildPlain`（C1，§4.1）；`epoch_n`/`epoch_run` 可为 NULL，表示「发送方当时还没有纪元」（I1，§4.4）；~~`prior_threads`~~（rev.8 删除：孤儿修复没有持久的待补状态，§4.5）；`own_origin = 1` 表示当前这一轮分页要带 `includeOwnOrigin`（M10，§4.4）。
  - 每个 `(peer, mode)` 只留当前 `log_id` 的一行（rev.7，M8，§4.7）。
- **`log_epochs` 加列 `hi INTEGER`**（rev.8，I-6）：每个纪元发出过的最高 rowid，供 §4.4 情形 3 比较。写入见 §4.4（开下一个纪元时补写、干净停机与换纪元时写、`deleteThreads` 时取较大值），都不在常见的提交路径上。~~已有的行为 NULL，退回现存最大值。~~ **rev.9（m5）：v6 迁移在同一个事务里为每个已关闭的纪元填好 `hi`**：一次 `SELECT rowid / EPOCH AS n, MAX(rowid) FROM events GROUP BY n`（按 rowid 顺序扫一遍 `events`，只在迁移时），对 `n` 小于当前最大纪元号的行 `UPDATE log_epochs SET hi = ? WHERE n = ?`（v5 之前的行落在 `n = 0`，没有 `log_epochs` 行，情形 3 对它退回现存最大值）。迁移以后不再有「`hi` 为 NULL 的已关闭纪元」，情形 3 的比较只读 `log_epochs`。
- **建表 `thread_repairs`**（rev.9，CRIT-B，§4.5）：

  ```sql
  CREATE TABLE thread_repairs (thread_id TEXT NOT NULL, peer TEXT NOT NULL, mode TEXT NOT NULL,
    started_at INTEGER NOT NULL, PRIMARY KEY (thread_id, peer, mode)) WITHOUT ROWID;   -- rev.9 快检 m-a：键含 peer、mode
  ```

  一行表示「这个 Thread 的孤儿修复开始了、还没完成」。写入、删除与上限见 §4.5；`deleteThreads` 在同一事务里删它（§3.3 的删除一条）。启动时（`armLog()` 时，与墓碑一起）读进内存集合，常见路径零语句。
- kv `retiredLogIds`（rev.8，M-7）：换号重建换下来的 `logId` 列表（§3.1、§4.4）。
- **删 `origin_seq_max`**（rev.7，I4、M7）：`DROP TABLE origin_seq_max`；重建插入触发器 `events_totals_ai`，只保留 `events_totals` 那一半（今天 `store.ts` 95–116 行的 `EVENTS_TOTALS_AI`，删掉 102–116 行的 `origin_seq_max` 插入）；`rebuildEventTotalsIfNeeded`（约 1473–1490 行）不再清空和重建它；`WITHOUT_ROWID_TABLES`（约 141–144 行）去掉它；更早的阶梯里升级 `origin_seq_max` 的步骤（约 453–460、1010–1011、1448–1462 行）在 v6 之前照旧执行，v6 再删表。
  - 理由：阶段 2 不再拉补，`origin_seq_max` 只剩 `lag()` 一个读者，而它在每次插事件时都多写一个 B 树叶子。滞后改为按链路的日志滞后（§4.9），不需要逐 `(Thread, origin)` 的位置。
  - 依赖它的另外两处改读 `events`：墓碑快照（§3.5）和 Root 重跑的 `thread_hosts` 回填（§3.3）。
  - 预期每次提交少写约一页（每个被插入的 Thread 一个 `origin_seq_max` 叶子；480 单录制里每提交约 19 页，即约 5%），**以 `npm run gate:pages` 的实测为准**，结果记入阶段 2 的交付报告（§9）。
- 删 kv `replicationDirty`、`backfill`。读写它们的代码在同一个版本里删掉（§6）。升级时残留的 dirty 集不需要：协议 5 的第一次分页从位置 0 开始（§4.8）。
- `PRAGMA user_version = 6`。

v15 的 `origin_seq_max.known` 列和对应的部分索引改动（I4、R8）**不再需要**（§4.5）。

## 4. 链路层（阶段 2，协议 5）

### 4.1 角色与对端键

- `peerKey`：TLS 链路是对端的 `hostId`，明文链路是对端的 host 名，与 `events.origin_host` 的取值规则相同。
- 每条连接（`Peer` 对象）上，两个方向各有一个状态：
  - 本机作为**发送方**：`catchup | live(sentUpTo)`。
  - 本机作为**接收方**：`idle | paging | live`，另加持久的 `{ epoch, pos }`。
- 状态挂在 `Peer` 对象上。每条新连接两个方向都从 `catchup` / `idle` 开始（I10）。
- 接收方忽略**非当前** `Peer` 的帧和页响应，例如被取代的上行。持久位置按 `(peerKey, logId, mode)` 存（rev.7）。
- **相关性模式 `mode`**（rev.7，C1）。发送方用哪条 `relevant` 规则（§4.2），取决于本机在这条链路上的角色和链路类型：
  - `fromRoot`：发送方是 Root，接收方是子 Host（按 `thread_hosts`）。
  - `fromChildTls`：发送方是 TLS 子 Host，接收方是 Root（只送本机 hostId 起源的行）。
  - `fromChildPlain`：发送方是明文子 Host，接收方是 Root（送非 Root 起源的行）。
  - 问题：rev.6 的位置只按 `(peerKey, logId)` 存。接收方在一种规则下推进过的位置，越过了这种规则不选、另一种规则却要选的行。A、B 互换 Root 角色以后（把原来的子 Host 配置成 Root、原来的 Root 改为连它），接收方拿旧位置去问，这些行永远不会再送。例：B 作为 A 的子 Host 时（`fromRoot`），A 起源、但与 B 无关的 Thread 的行都被越过；B 当上 Root 以后要 A 起源的全部行（`fromChildTls`），旧位置让它们全部丢失。
  - 做法：接收方由自己的角色和链路类型算出 `mode`（本机是子 Host、对端是上行 → `fromRoot`；本机是 Root、对端是 TLS 子 Host → `fromChildTls`；明文 → `fromChildPlain`），按 `(peerKey, logId, mode)` 查位置，没有就从 0 开始（§4.8）。`log/page` 带上 `mode`；发送方按自己在这条连接上的角色算出它会用的模式，两者不同（只在两端对角色的看法暂时不一致时出现，例如一端已按新配置重启、另一端还没有）就回 `{ error: "mode_mismatch" }`，不扫描。~~接收方不动位置，由 2 s 定时器重试~~ **rev.8（M-11）：接收方收到它就关闭这条链路**（位置不动）。角色是在连接建立时定下的，同一条连接上重试只会一直得到同样的回答；关闭以后按今天的重连逻辑重新握手，两端按新角色建立新的 `Peer`。
  - 角色在一条连接（一个 `Peer` 对象）上不变，所以帧不带 `mode`：接收方进入 `live` 时的那一页已经确认了模式。
  - 代价：角色互换以后，每个方向在新模式下从 0 引导一次，已持有的行由批量 `holds` 跳过（§4.6）。角色互换很少发生。
  - 不变量 N37（§5）。

### 4.2 相关性（一个函数，帧和分页共用；关 R2）

`relevant(peer, row)`：

- **Root → 子**：`thread_hosts` 里有 `(row.threadId, peer)`（名字或 hostId 任一匹配），且 `since ≤ row.rowid`，且 `row.originHost ∉ keys(peer)`（不回送，§9 #7）。
  - 「`since ≤ rowid`」是「按行当时的相关性」：加入点之前的行不进条目，由 §4.5 的 `prior` 恰好送一次。
- **子 → Root，TLS**：~~`row.originHost ∈ keys(self)`~~ **rev.7（M1）：`row.originHost = self.hostId`**，只送以本机 hostId 为 origin 的行。
  - 原因：Root 在 TLS 链路上要求 `env.eventHostId` 等于链路的 hostId、`env.host` 等于链路的名字（`daemon.ts` 约 5955–5958 行）。明文时期以名字为 origin 写下的行（`origin = originHost ?? eventHostId ?? host`，`store.ts` 约 1690 行，旧行没有 `eventHostId`）经 TLS 送过去只会是 `rejected(bad_identity)`；Root 早已持有的由提前的 `holds` 消费（§3.4）。不送它们，省掉带宽和拒绝计数。
  - 明文转 TLS 时尚未送到 Root 的名字 origin 行，经 TLS 本来也送不进去（身份校验），这一条不改变结果，见 §11。
- **子 → Root，明文**（R2，**v16 细化**）：`row.originHost ∉ keys(root)`。
  - 也就是说，子 Host 也送它从直连收到的别人起源的行。子 Host 的日志顺序就是它的因果顺序，所以它持有的创建事件一定先于它对这个创建的回复到达 Root。Root 没有暂存也不会收到孤儿。
  - Root 起源的行不回送。
  - 实时帧另外跳过本次提交里 `via = 上行` 的行；分页靠 origin 规则已经排除了大部分这类行，剩下的（别的子 Host 起源、经 Root 转来的行）Root 用 `holds` 一次主键读就跳过（§3.4）。
  - 这只在明文下多占一些带宽，TLS 不变。
- ~~**视界**（rev.2，MINOR 7）：分页另外跳过 `last_activity` 早于接收方 `horizon` 的 Thread。~~ **rev.3 删除**（S2-C2，§3.5）：发送方不按视界过滤。
- **`includeOwnOrigin`**（rev.7，M10）：页请求带 `includeOwnOrigin: true` 时，上面「不回送」的那一半条件（`row.originHost ∉ keys(peer)`）在这次请求里不适用，接收方自己起源的行也选出来。触发条件与用途见 §4.4。
  - `fromRoot` 与 `fromChildPlain` 照做。`fromChildTls` 的发送方**忽略**它：TLS 子 Host 只能为自己起源的事件作保，Root 的身份校验会拒绝它转来的 Root 起源行，放宽它会让子 Host 冒充 Root 写事件。限制记入 §11。
  - 只用于页，不用于帧。
- **帧与页的关系**（rev.3，MINOR 3）：除了上面明文的 `via` 一条，帧和页用同一个 `relevant`。`via` 不存进 `events`，页做不到这一条，所以页选出的条目是帧的**超集**，多出来的只有「经上行收进来、别的子 Host 起源的行」，它们在 Root 上已经持有，由 `holds` 跳过。N5 按这个关系表述。

### 4.3 帧

```
Entry      = { pos, originHost, originSeq, env }   // rev.2：origin 取自列（MINOR 8）；rev.8：originHost = COALESCE(origin_host, event_host_id, host)（I-1）
log/append { id, epoch, after, upTo, entries: Entry[], prior?: [{ threadId, joinAt, entries: Entry[] }], catchup?: true }   // rev.7：joinAt（I3）
thread/events { events: env[] }   // 只有 live-only 事件，不带位置
```

- `id` = 发送方 `logId`，`epoch` = 发送方当前的 `{ n, run }`（rev.2，C2）。帧总是带纪元：帧只在插了事件的提交之后产生，而插事件之前纪元已经打开（§3.1）。
- ~~**`cont: true`**（rev.7，I2）~~ **rev.8 删除**：孤儿修复不再需要它（§4.5）。
- 条目显式带 `originHost`/`originSeq`（rev.2，MINOR 8）：`importPage` 导入的行，JSON 里没有这两个字段（`store.ts` 约 1497 行由列补上），只发 JSON 会丢掉位置。接收方以条目里的值为准。
- `epoch` 是发送方**当前**打开的纪元。按需打开（§3.1）时，一条连接上的纪元可能变化一次（本次运行第一次写事件、或纪元写满）；接收方按 §4.6 把纪元变化当作身份变化，重新请求一页。
- 提交钩子对每个处于 `live` 的对端，从行表里按 `relevant` 选出条目，经 `Peer.enqueueAfterCommit`（§3.2，rev.3）入队一帧 `after = sentUpTo`、`upTo = 本次提交行表里最后一个 rowid`，然后 `sentUpTo = upTo`。
  - `upTo` 覆盖整次提交，包括被过滤掉的行。
  - `fromRoot` 的相关性（rev.7，I7；**rev.8 改**，CRIT-1、M-1）：对每个 `(Thread, 对端)`，
    1. 先查本次行表里这个 `(Thread, 对端)` 的 `add` 项：有就按 `since ≤ row.rowid` 判断（`rowid < since` 的行由 `prior` 送，M-1）；
    2. 否则调用 `threadHosts.hostsOf(threadId)`（`store/thread-hosts.ts` 66–86 行）：缓存命中不发语句；**未命中读一次 `thread_hosts` 并填进缓存**。这时 `COMMIT` 已经完成，读到的是已提交的行，可以直接填缓存。这些行来自更早的提交，`since` 必然小于本次提交的任何 rowid。
    - rev.7 写的「提交钩子只看内存，不发语句」是错的（rev.8 评审 CRIT-1）：缓存是 4096 个 Thread 的 LRU（`thread-hosts.ts` 24 行，淘汰在约 147 行），而 `note()` 遇到本机的键在任何查找之前就跳过（96–97 行），`insertEventRow` 只把 `[originHost, 指派目标, parentHost]` 交给它（`store.ts` 约 1361–1365 行）。所以一个普通 Thread 里 Root 起源的回复既不查表，也不在行表里留 `fill`。阶段 1 碰巧没事，因为扇出在事务里调 `hostsOf`（`daemon.ts` 约 6311 行）；阶段 2 去掉扇出以后，Root 上超过 4096 个 Thread 时，被淘汰的 Thread 里的回复找不到任何对端，`sentUpTo` 越过它，子 Host 永远收不到。
    - 代价：每次提交里每个未命中的 Thread 一次读（主键前缀），之后命中。Root 起源的提交大多落在活跃的 Thread 上，它们在缓存里。
  - 一次提交对某个对端选出 0 条、也没有 `prior` 时，**不发帧**，`sentUpTo` 也不动。接收方的位置停在旧值，下一帧的 `after` 仍然等于它。
  - **只带位置的帧**（rev.7，I5）：上一条有一个例外。本次提交最后一个 rowid 与 `sentUpTo` 之间**相隔超过 `N_POS` 个 rowid**（初值 1000，rev.8 见下）（同一纪元内；跨纪元一律算超过）时，即使选出 0 条，也入队一帧 `log/append { id, epoch, after: sentUpTo, upTo, entries: [] }`，然后 `sentUpTo = upTo`。接收方照常推进位置（§4.6），位置在下一个 `BEGIN` 搭车落盘（§4.7）。
    - 问题：与某个对端无关的提交从不移动它的位置。一个只参与少数 Thread 的子 Host，位置可能停在几天前；断开重连时，发送方要从那里把几天的日志重扫一遍。
    - ~~为什么是 1000（一页预算 20,000 行之内）~~ **rev.8（I-5）如实重述**：rev.7 的论证依赖「一页扫 20,000 行」，而评审估计 5 ms 的时间上限实际只够扫约 1,000–2,500 行，20,000 的行数上限永远碰不到（rev.8 已删，§4.4）。所以 `N_POS` 与「一页能扫多少」只是同一量级：取 1000，重连时的重扫约为一到几页。一帧约 100 B，按约 1000 事件/秒，每个这样的对端每秒至多一帧。**这是一个待测的初值**：实现后用 `perf-p99` 量出一页 5 ms 实际扫过的行数 R，把 `N_POS` 定为不超过 R，并把 R 与选定值写进交付报告（§9）。按 rowid 差计数，不数行：rowid 在纪元内连续，回滚留下的空洞只让帧早一点发。
  - **`prior` 的预算**（rev.7，M6）：提交钩子在主线程上同步读 `prior` 的行。一次提交里所有加入点的 `prior` 合计超过 `PRIOR_HOOK_BUDGET = 64 KiB` 时，钩子停止读取（逐行累计字节，超过就停，不先读完再判断），对这个对端不发本次的帧，把它切到 `catchup`，入队一帧 `log/append { id, epoch, catchup: true }`。接收方转去分页，由页按 §4.5 的分块送 `prior`。这把提交路径上的额外读限制在约 64 KiB，代价是大 `prior` 多一个往返。rev.3 的阈值是 1 MiB，也就是允许一次提交在主线程上读 1 MiB。
- **字节上限**：条目超过 1 MiB 就拆成多帧，`after`/`upTo` 首尾相接（R9）。~~每帧至少一个条目（M1）。~~ **rev.7（M11）：每帧至少一个条目或一行 `prior`**；例外只有两种不带行的帧：`catchup: true` 和上面只带位置的帧。
- **`catchup: true`**（rev.2）：没有条目，只表示「发送方已把你切到 `catchup`」。接收方无论 `after` 是否匹配都进入 `paging`，从自己的位置开始。用于 `prior` 超过提交钩子的预算（rev.7 起 64 KiB，§4.5）和提交钩子异常（§3.2）。
- live-only 事件单独成帧，用 `thread/events`，不带位置。接收方总是应用它们，不影响位置（M5、§9 #9）。

### 4.4 分页追赶（接收方驱动）

```
log/page { mode, id?, epoch?, after, priorCursor?, includeOwnOrigin?: true }   // rev.3：去掉 horizon（S2-C2）；rev.7：mode（C1）、includeOwnOrigin（M10）
  →  { id, epoch?, mismatch?: true, after, upTo, entries: Entry[], prior?, priorCursor?, done }   // rev.7：epoch 可缺（I1）
  →  { error: "mode_mismatch" }   // rev.7（C1，§4.1）；rev.8（M-11）：接收方收到它就关闭链路
// rev.8（I-4）：请求与响应都带接收方的代号 gen，见下
```

**日志身份**（rev.2，C2，N23）。v16 原文的页响应不带身份：发送方的库被替换（新 `logId`）或从备份恢复（纪元回退）以后，接收方拿旧位置去问，新日志里 ≤ 旧位置的行全被当作重复丢掉。

- 接收方每个 `(peerKey, logId, mode)` 存 `{ epoch: { n, run } | 无, pos }`，请求时带上 `mode`、它最近一次用过的 `id`、`epoch` 和 `after = pos`（第一次在这个模式下连这个对端时 `id`、`epoch` 都不带，`after = 0`）。
- **相容由发送方判断**（rev.3，S2-C1）。请求的 `id` 与自己的 `logId` 相同，并且 **`log_epochs[n_R].run == run_R`**（一条主键读），才扫描。否则（`id` 不同、`log_epochs` 里没有 `n_R`、或同号不同 `run`）不扫描，直接回 `{ id, epoch, mismatch: true, entries: [], upTo: after, done: false }`。请求不带纪元（`after = 0` 的第一次请求）总是相容。
  - rev.2 的规则是「`n_R` 小于自己的 `n`，或 `n` 相等且 `run` 相同」就相容。它挡不住这个序列：发送方停在纪元 5（接收方记的是 `{5, a}`）→ 从纪元 4 的备份恢复 → 重启得到 `{5, b}` → 再重启得到 `{6, c}` → 才重连。`5 < 6`，按 rev.2 相容，接收方从旧位置继续，恢复后的分支在纪元 5 区间里写的行全被跳过。按 rev.3，`log_epochs[5].run = b ≠ a`，回 `mismatch`。
- **没有纪元的日志**（rev.7，I1）。rev.6 没有定义「发送方还没有纪元」：`log_epochs` 为空（v5 升级以后还没写过事件，或全新的库）时，响应里的 `epoch` 是什么、接收方记下什么，都没写；接收方若记下一个空纪元再拿去请求，按上一条会被判 `mismatch`、重置、立即重请求，形成热循环。规则：
  - `log_epochs` 为空的发送方，响应里**不带** `epoch`。接收方记下「没有纪元」（`epoch_n`、`epoch_run` 为 NULL）。
  - **`after = 0` 的请求总是相容**，不论带不带纪元、带的是什么；发送方**从不**对 `after = 0` 回 `mismatch`。位置 0 之前没有行，不存在「跳过」。
  - 不带纪元、`after > 0`、`id` 相同的请求也相容：接收方只在发送方还没有纪元时记下「没有纪元」，那时发送方的行全是 v5 之前的行，rowid 都小于第一个纪元的基数 `EPOCH`；v5 之后的插入全部落在纪元里（§3.1），这些旧行不会再增加，恢复备份也只会让它们变少、不会让新行落进 `(0, after]`。发送方另外断言 `after < EPOCH`，不成立按不相容处理。
  - 帧总是带纪元（§4.3）。`live` 的接收方记的是「没有纪元」而帧带了纪元时，按下面「帧」一条转 `paging`，用「没有纪元」和自己的位置请求，按上一条相容，记下新纪元。只多一个往返，只发生一次。
  - **`mismatch` 之后的重请求走 2 s 定时器**，不再「立即」：即使将来又出现一种没想到的不相容情形，最坏也只是每 2 s 一个空响应，不会热循环。正常的 `mismatch`（换库、恢复）只多等至多 2 s。
- **发送方发现「对端见过我已经没有的行」**（rev.7，M10）。下面三种请求都说明本机的日志丢过对端已经收到的行：
  1. 请求带 `id` 且 `after > 0`，而 `id` 不等于本机的 `logId`，**也不在 kv `retiredLogIds` 里**（rev.8，M-7）：本机的库被换过（丢库重建、换了机器但沿用名字或凭证）。纪元号用尽的换号重建（§3.1）也换 `logId`，但不丢任何行；它在同一个事务里把旧 `logId` 追加进 `retiredLogIds`（每次几十字节，换号重建本来就极少发生），所以对端带着旧 `logId` 来请求时不武装。对端按 §4.4 接收方规则从 0 引导，不需要本机做什么；但对端那里有本机起源的旧行，本机已经没有。
  2. `id` 相同、`after > 0`，`log_epochs` 里没有 `n_R` 或同号不同 `run`（回 `mismatch` 的那些情形）：本机从备份恢复过，对端见过的纪元本机已经没有。
  3. `id` 相同、纪元相容，但 `after` 大于本机在 `after` 所在纪元 `k = ⌊after / EPOCH⌋` 里**发出过的最高 rowid** `hi(k)`（rev.8，I-6；rev.7 比的是现存的最大 rowid，删除会让它下降，造成误报）。`hi(k)` 的取法：`k` 是当前打开的纪元时为内存里的 `nextRowid − 1`；否则为 `log_epochs.hi`（v6 新增列，§3.7），它为 NULL 时（v6 之前关闭的纪元）退回 `SELECT MAX(rowid) FROM events WHERE rowid >= k·EPOCH AND rowid < (k + 1)·EPOCH`。`log_epochs.hi` 的写入都很少发生：(a) 打开纪元 `n` 的 FULL 事务里，若纪元 `n − 1` 的 `hi` 为 NULL，就写入它区间里现存的最大 rowid（上一次运行没有关闭它就崩溃了；WAL 尾丢失时这正是幸存的最大值，丢掉的行在它之上，情形 3 因此能发现）；(b) 干净停机与运行中换纪元时，写当前纪元的 `hi = nextRowid − 1`；(c) `deleteThreads` 的事务里，写当前纪元的 `hi = MAX(hi, nextRowid − 1)`，这样删掉最新的行以后再崩溃，(a) 也不会把 `hi` 取低。用 `after` 所在的纪元而不是请求里的 `n_R`：接收方记下的纪元是响应时发送方的当前纪元，它的位置可能还在更早的纪元里。这说明本机丢过这个纪元的尾部（WAL 尾丢失，或备份是在这个纪元当中做的）。接收方的位置总是发送方某个已提交行的 rowid（帧的 `upTo` 是提交的最后一行，页的 `upTo` 是扫过的最后一行），所以位置超过本机现有的最大 rowid，就说明那些行丢了。例外是本机后来删掉了这个纪元末尾的行（`deleteThreads`），见下面的代价。
  - 三种情形下，本机照常回答（情形 1、2 按上面的规则回 `mismatch`，情形 3 照常扫描），并**武装本机的本机起源恢复**：在一个独立的小事务里 `UPDATE log_received SET pos = 0, epoch_n = NULL, epoch_run = NULL, prior_cursor = NULL, own_origin = 1 WHERE own_origin = 0 AND mode <> 'fromChildTls'`，并把在线的相应入向链路切到 `paging`、从 0 开始。这是罕见事件，不搭车。
    - **幂等**（rev.8，M-7）：已经在恢复中的行（`own_origin = 1`）不再置 0，恢复过程中再次武装不会让进度从头来过。
    - **不武装 `fromChildTls`**（rev.8，M-7）：TLS 子 Host 忽略 `includeOwnOrigin`（§4.2），给 Root 的这条入向链路重新引导没有用处。
    - **内存状态一起重置**（rev.8，I-4）：接收方在启动时把 `log_received` 的每一行读进内存（包括当前不在线的对端），武装时对每个受影响的记录同时更新内存里的 `pos`、纪元、`priorCursor`、`own_origin`，并把它的代号 `gen` 加一（见下面的「代号」）。否则一个不在线对端的内存位置还是旧值，下一次搭车写会把重置盖掉。
  - 接收方对 `own_origin = 1` 的行，这一轮分页的每个请求都带 `includeOwnOrigin: true`（§4.2），直到 `done: true`，然后在同一次位置落盘里把 `own_origin` 清零。发送方因此把本机起源的行也送回来；本机仍持有的由批量 `holds` 跳过，丢掉的照常存回（序号若已被重用，走 §3.4 的 NULL 序号路径）。
  - 新建的 `log_received` 行 `own_origin = 0`。全新的 Host 不需要回声：对端没有它起源的行；丢库重建的 Host 由情形 1 武装（对端带着旧 `logId` 来请求）。
  - 为什么从 0 而不是从当前位置：武装可能发生在恢复之后的某一次运行里（对端很久以后才连上），那时本机在这个对端的日志上的位置可能已经越过了那些行（之前的引导没带 `includeOwnOrigin`）。从 0 开始总能覆盖。代价是每条入向链路重新引导一次，按 §4.8 的节奏进行。
  - ~~代价与误报：情形 3 在删除纪元末行以后也成立~~ **rev.8（I-6）**：rev.7 的两种误报都已消除：删除不再降低比较的基准（比的是 `hi(k)`，不是现存最大值）；`prior` 截断的 `upTo` 改为扫过的最后一个真实 rowid（§4.5），不再是可能落进前一个纪元的 `since − 1`。剩下的代价只是真实丢失时每条入向链路重新引导一次。
  - 不变量 N41（§5）。
- **接收方**收到页响应，先看身份：
  - `id` 不同：按新的 `(peerKey, id, mode)` 找位置；没有就是 0（这就是 §4.8 的引导）。rev.7（M8）：同一 `(peerKey, mode)` 旧 `log_id` 的行在下一次位置落盘时删掉（§4.7）。
  - `mismatch: true`：**把这个 `(peerKey, id, mode)` 的位置与 `priorCursor` 重置**（位置为 0），记下响应里的纪元（可能没有，I1），~~立即重新请求~~ 由 2 s 定时器重新请求（rev.7，I1）。
  - 没有 `mismatch`：应用这一页，记下响应里的纪元（它可能比请求里的大，正常重启就是这样：旧纪元的 rowid 都小于新纪元的）。
  - 接收方**自己不比较纪元号**。rev.2 的「`n` 更小或同号不同 `run` 就重置、`n` 更大就保留」整条删除，判断全部交给发送方的 `log_epochs`。
- **代号 `gen`**（rev.8，I-4）。接收方的每个位置记录在内存里有一个代号，每次把位置往回拨（`mismatch` 重置、武装）都加一。每个 `log/page` 与 `log/prior` 请求带上发出时的 `gen`，响应原样带回。接收方**只在响应的 `gen` 与 `after`（`log/prior` 为 `threadId` 与 `cursor`）都等于当前状态时才应用**，否则丢弃。
  - 问题：rev.7 的重置与在途请求赛跑。重置之前发出的页请求，响应在重置之后到达，会按旧的 `after` 把位置推回很高的值，重置就失效了。`gen` 让这样的响应被丢弃。`gen` 只在内存里：重启后没有在途请求。
- **帧**：`live` 状态下，帧的纪元必须等于接收方记下的纪元，否则按 §4.6 丢帧、转 `paging`，用记下的旧纪元请求，由发送方判断相容。纪元在一条连接上正常变化（按需打开、纪元写满）时，这一步只多一个往返。
- 重置与新纪元和位置一起，经 §4.7 持久化。崩溃在落盘之前，重启后接收方仍带旧纪元请求，发送方再回一次 `mismatch`，结果相同。

**发送方**：

- **处理函数同步回响应**（rev.2，MINOR 1）：今天 `Peer.receive` 对请求是 `await run()` 之后才 `respond`（`protocol/src/peer.ts` 133 行），中间隔着微任务，组提交的微任务可能插进来，先发出一帧日志帧。所以 `Peer` 新增 `handleSync(method, (params, peer, reply) => void)`：`receive` 不 `await`，处理函数在切换状态的同一个同步步骤里调用 `reply(result)`，`reply` 直接 `respond`。
- 处理函数开头断言 `!store.inTransaction`，不成立就 `setImmediate` 推迟，推迟后的回调再检查一次。这样它只读已提交的行，整个处理过程只读、不开组；`reply` 发生时没有打开的组，闸门不扣它。
- 收到请求即把该对端的发送状态设为 `catchup`：之后的提交不再给它发日志帧。
- ~~扫描分两步（R10）：先 `SELECT rowid, thread_id, origin_host, origin_seq … LIMIT 501`，再对相关的行按 rowid 读 `json`。~~ **rev.7（I7、M5）：一条语句完成扫描与相关性，带行预算（I5）。**
  - rev.6 的两步有两个问题：`fromRoot` 的相关性要 `(Thread, 对端)` 的 `since`，而相关性缓存（§3.3）只存 Host 集合，没有 `since`（I7）；要么每行再查一次表，要么动用提交路径上的 LRU 缓存，两者都不好。并且两步意味着每个相关行再发一条语句（M5）。
  - ~~`fromRoot` 的语句（rev.7：`since` 子查询加 `EXISTS`，`CASE` 只对相关行取 `json`）~~ **rev.8（I-1、I-5、M-4）改写**：

    ```sql
    SELECT e.rowid, e.thread_id, COALESCE(e.origin_host, e.event_host_id, e.host) AS origin,
           e.origin_seq, e.at
    FROM events e WHERE e.rowid > ? ORDER BY e.rowid
    ```

    **rev.9（IMP-1）：`fromRoot` 的扫描只取元数据，不取 `json`。** 一页扫过的行里大多与这个子 Host 无关；rev.8 把每一行的 `json` 都拷进 JS（字符串分配与解码），即使溢出页本来就读过，这份拷贝也是白付的。扫描停下以后，对相关行的 rowid 再取 `json`：`SELECT rowid, json FROM events WHERE rowid IN (…)`，`IN` 的长度只取 500、64、8、1（与批量 `holds` 相同的块长，§4.6；语句缓存只多 4 条文本）。rowid 主键查找，页刚扫过、都在缓存里。一页至多 500 个条目，所以通常是一条 500 的语句加几条短的。字节预算（1 MiB）在取 `json` 时累计，超过就在那一行截断（`upTo` 取最后一个放进页里的行，§4.4 下文）。

    - **origin 用 `COALESCE(origin_host, event_host_id, host)`**（I-1）：Round 86 之前的行没有 `origin_host`（`store.ts` 约 913–914 行加列，从没回填），SQL 里 `NULL NOT IN (…)` 与 `NULL = ?` 永远不为真，rev.7 的扫描永远不送这些行。这个表达式与 `store.ts` 约 1690 行写入时的取法一致。不做 v6 回填：表达式在读时算，不改任何行，也不付一次全表 UPDATE。条目的 `originHost` 用同一个值，`originSeq` 照列原样（可能为 NULL）。
    - **相关性只看 `since`**（I-5、M-4）：`fromRoot` 时，行相关当且仅当 `since IS NOT NULL AND since ≤ rowid`，并且 `origin ∉ keys(peer)`（不回送；`includeOwnOrigin` 时去掉这一条）。`since` 是这个 Thread 对这个对端的 `MIN(since)`（两个键）。rev.7 的 `EXISTS` 与 `MIN(since)` 问的是同一件事（M-4），删除。
    - **`since` 在 JS 里按页缓存**（I-5）：扫描语句不再带子查询。处理一页时，用一个本页的 `Map<threadId, since | null>`；未命中时执行一次 `SELECT MIN(since) FROM thread_hosts WHERE thread_id = ? AND host IN (?, ?)`（主键探测）。一页里同一 Thread 的行通常很多，所以探测次数是「本页的不同 Thread 数」，不是行数。这个 Map 只活一页，不碰提交路径上的 LRU（见下一条）。
    - **溢出链的代价如实记下**（I-5）：`events` 的列顺序是 `json` 在前，`type`、`origin_host`、`origin_seq` 在后（`store.ts` 约 791、795、913–914 行）。SQLite 读 `json` 之后的任何列，都要把 `json` 的溢出链读完。所以 rev.7「无关行的大 JSON 不读」不成立：只要读 origin，就读了 `json`。rev.8 因此直接取 `json`（反正已经读了），省掉第二次读。**不为此重排列**：重排要重建 `events` 表（全表复制、所有索引重建），收益只在大 JSON 的无关行上。这一项的实际代价由 `gate:pages` 与 `perf-p99` 量出，写进交付报告（§9）；若显著，另立一项再议。
    - `seq`、`type` 不再取（`cont` 已删，§4.3）；`at` 给 `prior` 块的 `joinAt`（§3.5）；`since = rowid` 的行就是加入点（`since ∈ (after, upTo]` 的 Thread 带 `prior`，§4.5）。
  - `fromChildTls`、`fromChildPlain` 不查 `since`，相关性只看 origin，所以在 SQL 里一次决定（rev.9，IMP-1：保留 `CASE … THEN json END`）：TLS 是 `CASE WHEN COALESCE(origin_host, event_host_id, host) = ? THEN json END`（本机 hostId，M1），明文是 `CASE WHEN COALESCE(origin_host, event_host_id, host) NOT IN (?, ?) THEN json END`（Root 的两个键；`includeOwnOrigin` 时直接取 `json`）。无关行的 `json` 不进 JS。
  - 不碰相关性缓存：页扫描是追赶路径，它读过的大量 Thread 若填进 LRU（上限 4096），会把提交路径上的热项挤掉。
  - **预算**（I5；rev.8 改为只按时间，I-5）：语句用 `iterate()` 逐行读，满足任一条件就停：已放进 500 个条目；距处理开始达到 `PAGE_SCAN_MS = 5` ms（每 64 行看一次时钟）；条目与 `prior` 合计超过 1 MiB。~~`PAGE_SCAN_ROWS = 20,000`~~ 删除：评审估计 5 ms 只够扫约 1,000–2,500 行，这个上限永远碰不到。**时钟可注入**：扫描从构造参数取 `now()`，测试注入一个按行推进的假时钟（例如每读一行前进 5 µs），于是「每页扫多少行」在测试里是确定的，N39 不依赖机器快慢。`iterate()` 在这个同步处理函数里读完或 `return()`，不跨越同一语句的第二次使用（`store/core.ts` 27–28 行的语句缓存依赖这一点）。
    - 为什么要预算：rev.6 的页在 500 行**扫描**之后就停；I5 之前，对一个只参与少数 Thread 的对端，大段无关的日志要一页 500 行地往返。rev.8 的页扫到时间用完为止，只返回 ≤ 500 个条目；时间上限保证一页在 Root 的主线程上不超过约 5 ms。一页实际扫多少行（R）由实现后的 `perf-p99` 量出，`N_POS`（§4.3）与落盘间隔（§4.7）按 R 定。
- `upTo` = **扫过的最后一个 rowid**（rev.7，I5：即使这一页 0 个条目；被过滤的行也算扫过），空扫描时 `upTo = after`，不会回退（rev.2，MINOR 3）。因字节超过 1 MiB 而截断时，`upTo` 取最后一个放进页里的行的 rowid。**rev.8（I-6）：`upTo` 永远是一个真实扫过的 rowid（或 `after`），从不是算出来的值**；`prior` 截断见 §4.5。~~每页至少一个条目~~ rev.7（M11）：字节截断的页至少带一个条目或一行 `prior`；因行数或时间预算停下的页可以是 0 个条目，它仍然推进位置。
- `done` = 语句读到了末尾（没有因任何预算停下）。（rev.3：不再按视界过滤，§3.5。）
- **节奏**（rev.7，I6）：每条链路上至多一个在途请求（页或 `log/prior`，I9），接收方应用完一页才请求下一页；两页之间用 `setImmediate` 让出主线程。引导（§4.8）因此按「一页一往返」进行，每页在发送方至多约 5 ms，在接收方是几条批量 `holds`（§4.6）加上实际要写的行。
- `prior`：`thread_hosts` 里 `host ∈ keys(peer)` 且 `since ∈ (after, upTo]` 的 Thread。~~走 `thread_hosts_host_since` 索引~~ rev.7：就是扫描中 `since = rowid` 的行所在的 Thread（§3.3），不另查。超过 1 MiB 的按 §4.5 分块。
- **切到实时**：回答 `done: true` 时，在**同一个同步步骤**里把发送状态设为 `live(sentUpTo = upTo)`，再 `reply()`。
  - 此时没有打开的组，所以 `outbox` 是空的。
  - `reply()` 先冲掉的批里只可能有 live-only 帧，因为状态是 `catchup` 时不产生日志帧。
  - 之后的日志帧产生于之后的提交，在线路上一定排在响应之后。

**接收方**（**v16 改**：去掉帧缓存，关 I3、R12）：

- **页响应在消息处理函数里同步应用**，不经 promise 续延。`Peer.request` 增加同步响应回调：`receive` 收到响应时直接调用它，而不是 `resolve` 一个 promise。这样页响应与之后的日志帧按线路顺序处理。
  - v15 I3 的根因是：promise 在微任务里解析，而 `ws` 可能在同一个宏任务里连续派发多条消息。
- **`paging` 状态下丢弃所有 `log/append`**，不缓存。丢掉的帧都是发送方处理页请求之前发出的，它们的行 ≤ 页扫描开始时的已提交末尾，必定被这次或后续的页覆盖。
- 整页在一个同步步骤里应用，然后把内存位置推进到 `upTo`。
- `done` 为 false 就立即请求下一页；为 true 就进入 `live`。
- 请求失败（超时、断开）：位置不动。链路在线时由 2 s 定时器重试，每个对端至多一个在途请求（I9）。

**时机**：TLS 在 `host/ready` 之后，明文在 hello 完成之后，两端各自作为接收方发起第一次 `log/page`。

### 4.5 加入点之前的历史随帧送达（关 I4；**v16 改**，替代 `joined` 摘要与 `known` 列；rev.2：I7、关闭 v16 §12 #1）

- 一个 Thread 在 `(after, upTo]` 里对某对端变得相关（`thread_hosts.since` 落在这个区间），这一帧或这一页就带上 `prior`：该 Thread 中 `rowid < since`、且 origin 不是该对端的全部行，按 `seq` 顺序。rev.9（m6）：这里的 origin 同样是 `COALESCE(origin_host, event_host_id, host)`（§4.4，I-1），查询写作 `SELECT … FROM events WHERE thread_id = ? AND rowid < ? AND COALESCE(origin_host, event_host_id, host) NOT IN (?, ?) ORDER BY seq`，走 `UNIQUE(thread_id, seq)` 索引。
  - 帧的情形用行表里的新增项（rev.7 带 `since`，§3.2）判断；页的情形用扫描算出的 `since`（rev.7，§4.4；不再用 `thread_hosts_host_since` 索引）。
- 接收方**先应用 `prior`，再应用 `entries`**。~~`prior` 的行不查墓碑（rev.3，MINOR 6，§3.5）。~~ rev.7（I3）：`prior` 的行照常查墓碑，除非块里的 `joinAt` 晚于墓碑的 `deleted_at`（§3.5）。
- **补洞义务是持久的，却不需要新状态**：`prior` 应用完成之前，位置不会越过 `since`。中途可重试失败、断开或崩溃，都会从旧位置重新分页；`since` 仍在区间里，`prior` 就会再送一次。已经应用过的 `prior` 行由 `holds` 一次主键读跳过（§3.4）。
- **`prior` 失败**（rev.2，I7）：`prior` 的行 rowid < `since`，大多小于 `after`，「推进到上一条的 `pos`」对它没有意义。所以 `prior` 里任何可重试失败都让位置**停在 `after`**，整帧（或整页）按 §4.6 稍后重来。毒事件按 eventId 记，不按位置记（§4.6），所以 `prior` 里的毒事件同样能越过。
- **大小**（rev.2，关闭 v16 §12 #1）：不给 Thread 设大小上限，`prior` 自己分块。
  - **帧**：~~一个 Thread 的 `prior` 超过 1 MiB~~ rev.7（M6）：一次提交的 `prior` 合计超过 64 KiB（§4.3），发送方不发这一帧，把该对端切到 `catchup`，入队一帧 `log/append { id, epoch, catchup: true }`。接收方转去分页。
  - **页**：扫描遇到一个 `prior` 超过剩余预算的加入点 `since` 时，这一页在它之前截断：`entries` 只含 rowid < `since` 的行，~~`upTo = since − 1`~~ **rev.8（I-6）：`upTo` = 扫描中 `since` 之前最后一个真实扫过的 rowid**（没有就是 `after`；`since − 1` 可能不是任何行，甚至落进前一个纪元，让 §4.4 情形 3 误报），`prior` 带这个 Thread 的一块（≤ 1 MiB，至少一行），`priorCursor = { threadId, seq }` 指向这块的最后一行，`done = false`。
  - 接收方应用这一块，位置推进到这个 `upTo`（不越过 `since`；rev.8 起不再是 `since − 1`），带着 `priorCursor` 请求下一页。发送方从游标之后接着送这个 Thread 的 `prior`；送完最后一块，就照常继续扫描 `(upTo, …]`，这时 `since` 落在区间里，但 `priorCursor` 表明这个 Thread 的 `prior` 已经送完，不再重送。
  - ~~`priorCursor` 只在内存里。~~ **rev.3（MINOR 5）：`priorCursor` 持久化**，存进 `log_received.prior_cursor`，与 `pos` 一起按 §4.7 搭事务写。
    - 原因：rev.2 在断开后从头再送 `prior`。一个很大的 `prior`，如果每次重连都撑不到送完就又断开（例如链路不稳、每次在线时间短于送完所需），就永远停在 `since − 1`，形成重连活锁。持久化以后，每次重连从上次应用到的块之后续传，总进度单调。
    - 安全性与 `pos` 相同：持久化的游标只会落后于已应用的行，不会超前；落后的部分由 `holds` 跳过。
    - 接收方请求时带上持久化的 `priorCursor`。发送方的游标指向的 Thread 已不在这个加入点上（例如 Thread 被删），就忽略游标，从请求的 `after` 照常扫描（rev.8：不再是 `since − 1`）。身份 `mismatch` 时游标随位置一起清零。
  - 所以 `ws` 的 `maxPayload`（默认 100 MiB）不再是限制：任何一帧、一页都不超过约 2 MiB。
- 所以不需要 `origin_seq_max.known`、`joined` 摘要，也不需要 `pullThread`。

**孤儿修复：位置永不越过孤儿**（rev.8 改写；替代 rev.7 的按 Thread `log/prior` 待补表，CRIT-2、I-2、I-3、M-8、M-9）。

- **rev.7 的做法为什么不行**（rev.8 评审 CRIT-2、I-3）：rev.7 在「Thread 不存在 + 墓碑门控放行或 `cont`」时记一个待补项，存进 `log_received.prior_threads`。三个漏洞：(1) 触发它的创建在自己的组里提交，而待补项要到下一个 `BEGIN`（≥ 2 s 后）才落盘，中间崩溃，创建已持有，待补项再也不会产生；(2) `mismatch` 丢掉待补项，重新引导时若 `joinAt ≤ deleted_at`，历史被墓碑拒绝；(3) 超过 1024 项就重新引导，而重新引导产生同样的孤儿，再次溢出，无限循环。另外，没有墓碑的孤儿（墓碑已过期，或 v5 之前删除）根本不触发，位置越过它，工作丢失（I-3）。
- **rev.8 的规则**：在 `fromRoot` 和 `fromChildPlain` 链路上，**接收方的位置永远不越过一个孤儿行**。修复靠「再算一次」而不是持久的待补状态：崩溃或 `mismatch` 之后同一个孤儿会再次送到，再次触发。没有 `prior_threads`，没有上限溢出，没有重新引导循环。
- **孤儿的定义**：非创建事件，所在 Thread 在本机不存在，并且不属于下面两种确定拒绝：
  - 墓碑时间门控**不**放行（`env.at ≤ deleted_at` 且在快照内，§3.5）：`rejected(tombstoned)`，照常越过。它不是孤儿。
  - `orphan_expired`（早于保留期视界，§3.5）：照常拒绝并越过。本机按保留期本来就会删掉它。
  - 所以「墓碑之后的新行」（`env.at > deleted_at`）是合法的重新加入，算孤儿，触发修复；修复取回的历史跳过墓碑判定（§3.5）。
  - ~~实现：`writeRecordedEvent` 的孤儿分支（`daemon.ts` 约 6026–6036 行）改为返回 `orphan`。~~ **rev.9（CRIT-A）：孤儿判断挪到证据检查之前。** rev.8 只改了约 6026–6036 行的孤儿分支，但它前面还有证据检查：TLS 链路上（子 Host 从 Root 收，`opts.from.hostIdentity` 有值）`missingAssignmentEvidence`（约 5983–5990 行）在 Thread 不存在时对 Agent 事件返回 `{ kind: "order" }`（约 5833 行）、事件被暂存；没有 `assignmentId` 的报告在 Thread 不存在时直接抛 `bad_identity`（约 5828 行）。两者都让位置越过这一行，修复不会发生。
    - 新的顺序（`writeRecordedEvent` 里，`fromRoot`、`fromChildPlain` 链路）：`safeParse` → `stopped` → `seen` → `holds` → 身份校验（§3.4，M1）→ 墓碑判定（`tombstoned`，约 5971 行）→ `orphan_expired`（约 5974 行）→ **孤儿判断**：非创建事件，并且 Thread 在本机不存在、或 Thread 在 `thread_repairs` 的内存集合里（CRIT-B，见下），返回 `orphan`（不写、不进 `seen`、不暂存、不调用 `noteHostSeen`）→ 之后才是 `noteHostSeen`（约 5977 行）、证据检查（约 5983–5990 行）和其余步骤。
    - 判断只用已经在做的 meta 查找和两个内存集合（墓碑、修复标记），不多发语句。
    - `fromChildTls` 不变：证据检查与暂存照旧（约 5983–5990、6026–6036 行）。
    - 约 6026–6036 行的孤儿分支在这两种链路上因此到不了；它留给 `fromChildTls` 与非 Host 链路的调用。
- **接收方处理一页或一帧**：
  1. 先做批量 `holds`（§4.6）。
  2. 按顺序应用到**第一个孤儿之前**为止，位置推进到最后一个应用的行（不越过孤儿）。这一页里孤儿之后的行**一律不应用**，包括别的 Thread 的行：它们在重请求时再来，已持有的由 `holds` 跳过。这样本机 `seq` 顺序保持因果（M-8）：孤儿 Thread 的历史一定先于它之后的行写入，而不是之后的行先写、历史后补。
  3. 从这一页（第一个孤儿及之后）收集孤儿所在的不同 Thread，**每页至多 `ORPHAN_FETCH = 8` 个**，对每个依次发 `log/prior`。多出的 Thread 留给下一轮（下一轮的第一个孤儿就是它们）。**rev.9（m2）：每轮另有字节预算 `REPAIR_ROUND_BYTES = 4 MiB`**：这一轮已收到的 `log/prior` 响应合计超过它，就不再发新的请求，结束这一轮（第 4 步）。一个历史很大的 Thread 因此分几轮取完；每个 Thread 的 `cursor` 记在这条连接的内存里，下一轮从那里续取（断开或崩溃后从头取，已持有的行由 `holds` 跳过）。
  4. 历史全部应用以后，从保持住的位置重新请求页（`live` 时转 `paging`）。这时那些行已不再是孤儿。
- **`log/prior`**：`log/prior { mode, gen, id, epoch, threadId, before, cursor? } → { gen, threadId, entries: Entry[], cursor?, done }`。
  - 发送方返回这个 Thread 里 `rowid < before`（`before` = 第一个孤儿行的 `pos`）的全部行，按发送方本机 `seq` 顺序（`UNIQUE(thread_id, seq)` 索引），**忽略不回送规则**（I-2）：接收方自己起源的行也返回，因为接收方可能正是把它们裁剪掉了；Root 是接收方时，Root 起源的创建也返回。origin 一律按 `COALESCE(origin_host, event_host_id, host)`（I-1，§4.4）。
  - `fromRoot` 时发送方仍要求 `thread_hosts` 里有 `(threadId, 对端)` 这一行（任意 `since`），否则回空的 `done: true`：不把无关 Thread 交出去。
  - 每个响应 ≤ 1 MiB、至少一行（`done` 的空响应除外），`cursor` 是最后一行的 `seq`。
  - 处理函数用 `handleSync`、只读已提交的行，**不**改变发送状态（不切 `catchup`）。
  - 链路 `fromChildTls` 不用它（见下）。
- **应用历史**：先于被保持的行、逐条按 §3.4 分类；墓碑判定跳过（触发它的孤儿已通过时间门控，或 Thread 没有墓碑）。可重试失败：这一轮作废，位置不动，2 s 后整页重来。
- **修复标记 `thread_repairs`**（rev.9，CRIT-B）。
  - 问题：rev.8 靠「Thread 不存在」重新识别孤儿。历史的第一块里有创建；它提交以后、其余几块应用之前，这一轮若停下（崩溃、断开、可重试失败、字节预算），Thread 已经存在。重请求时被保持的孤儿行不再是孤儿，照常应用，位置越过它；创建与它之间的历史再也不会被取。
  - 做法：每个 `log/prior` 响应块在**一个**工作单元（`store.group`）里应用。第一块在同一个单元里 `INSERT OR IGNORE INTO thread_repairs(thread_id, peer, mode, started_at)`（这条链路自己的键）；`done: true` 的那一块在同一个单元里只 `DELETE` **这条链路自己的**标记 `(thread_id, peer, mode)`（那一块全都已持有、没有别的写时，删除单独成一个小单元）。内存集合在单元提交后更新（after-commit）。**任何一个标记**都让这个 Thread 的行按孤儿处理（rev.9 快检 m-a）；例外是本连接已经完成过这个 Thread 的修复（连接内存里的 `repaired` 集合）：这时别的 `(peer, mode)` 的标记不再让本连接停住，否则会每轮重修同一个 Thread。别的标记留给它自己的链路续修或过期。
  - 效果：只要标记在，这个 Thread 的行在 `fromRoot`、`fromChildPlain` 链路上就按孤儿处理（上面的孤儿判断），位置停住、修复再触发；重复的 `log/prior` 从头取时，已应用的行由 `holds` 逐行跳过。崩溃发生在任何两块之间，磁盘上要么没有标记（第一块还没提交，Thread 也不存在），要么有标记（Thread 存在但不完整），两种情况都会重新识别为孤儿。
  - **对端没有更多历史**：`log/prior` 回 `done: true`（含 `fromRoot` 回空），标记删除，**但只在 `before > 1`，或发送方明说它在 `before` 之下没有这个 Thread 的行（响应带 `none: true`，发送方确认过 `thread_hosts` 有这一行且查询为空）时才删**（rev.9 快检 CRIT）。`before ≤ 1` 的空响应什么也证明不了（位置 0 之下本来就没有行），标记保留。删除后 Thread 仍不存在，就是下面的「真正的孤儿」：越过并计数。
  - **本机删掉这个 Thread**：`deleteThreads` 在同一事务里删标记（§3.3、§3.7）。
  - **重连时恢复**：链路建立、进入 `live` 或 `paging` 之后，对与这条链路 `(peer, mode)` 相同的标记，**只在这个位置记录自标记写入以来没有被重置过时**（同一个 `gen` 与 `log_id`，且 `pos > 0`；标记写入时在内存里记下当时的 `gen`、`log_id`）才主动发 `log/prior`（`before` 取 `pos + 1`）。记录被重置过（`mismatch`、对端换 `logId`、角色互换把标记改挂到 `pos = 0` 的新记录）就不主动续修：`before = 1` 会得到空的 `done`、把标记删掉，旧行之后又被墓碑拒绝，Thread 永远残缺（rev.9 快检 CRIT）。这时保留标记，等这个 Thread 的下一行到达时按孤儿触发修复，`before` 取那一行的 `pos`。
  - **重置时改挂，不清除**：标记的 `(peer, mode)` 只决定「重连时由哪条链路主动续修」，不限制谁能修：任何一条 `fromRoot`/`fromChildPlain` 入向链路看到带标记 Thread 的行，都按孤儿处理并发 `log/prior`，并在第一块的单元里把标记改挂到自己。位置被重置时，标记留下，修复照旧经 `log/prior` 完成（它不受不回送规则限制，本机起源、又被本机裁剪的行也会取回）：
    - **`mismatch` 或对端换 `logId`**：标记按 `(peer, mode)` 记，不含 `log_id`，所以不用改；从 0 引导时这个 Thread 的行一到就是孤儿，`log/prior` 发往新日志，`before` 取那一行的 `pos`。
    - **角色互换**（模式变了，§4.1）：新模式的位置记录建立时，同一个写里 `INSERT OR IGNORE` 新键 `(thread_id, peer, 新 mode)` 再删旧键，修复由这个 Thread 的下一行触发（新记录 `pos = 0`，不主动续修，见上）；对端换成另一台 Host（例如子 Host 改连新的 Root）时，新链路看到这个 Thread 的行就按孤儿修复并写自己的标记，旧对端的标记留给旧对端续修或按下文过期。
    - **本机起源恢复武装**（§4.4）：同 `mismatch`，标记不动。
  - **上限**：`thread_repairs` 至多 1024 行。标记只在修复进行中或被中断时存在，正常情况下至多「入向链路数 × 8」行。到达上限时不开始新的修复：孤儿照样停住位置，链路的 `repairing` 健康信号（§4.9）一直亮着，直到已有的修复完成、标记减少。
  - **过期**（rev.9 快检 m-b）：`started_at < now − min(7 d, retention)` 的标记删除（与暂存行的过期同一个视界、同一个执行者：保留期开启时由保留期扫描做，关闭时由那个每日定时器做，§3.4），每删一行计数 `replication.repair_expired`，在 `/api/health` 可见。这样一个再也不回来的对端留下的标记不会一直占着上限。过期以后，这个 Thread 若之后又有行到达且 Thread 已存在，就不再修复（与「阶段 1 期间已经重建的 Thread」同类，§11）。
- **真正的孤儿**：历史应用完以后 Thread 在本机仍不存在（发送方那里也没有这个 Thread 的创建，例如发送方的副本本身残缺；或 `fromRoot` 回了空），这一行就是真正补不上的孤儿。接收方把这个 `threadId` 记进内存集合 `unresolved`，重请求时该 Thread 的孤儿按 `rejected(orphan)` 越过，并计数 `replication.orphan_unresolved`。~~只在本轮分页内有效，位置越过它就清掉~~ **rev.9（m1）：`unresolved` 挂在连接（`Peer` 对象）上、按发送方的 `logId` 分开，整条连接期间有效**：位置越过一个孤儿以后，同一 Thread 后面的行也不会再触发一次注定落空的修复。连接断开或发送方 `logId` 变化时丢弃；崩溃或重连只会让每个这样的 Thread 再试一次，有界。
- **`fromChildTls`（Root 从 TLS 子 Host 收）不做修复**（I-2）：孤儿照今天暂存进 `pending_events`（ADR-0009），位置照常越过，不发 `log/prior`。原因：TLS 子 Host 只送本机起源的行，Root 的身份校验也拒绝它转来的别人起源的行（`daemon.ts` 约 5955–5958 行），所以它给不出 Root 缺的创建。限制记入 §11。
- **与加入点 `prior` 的关系**：加入点的 `prior`（上文，带 `joinAt`）仍是**快路径**，覆盖正常的加入；孤儿修复是**修复路径**，只在接收方自己缺了 Thread（裁剪后重新加入、墓碑过期、v5 之前的删除）时才走。正常运行里零额外往返：新 Thread 的创建先于它的回复到达。
- **代价**：每个孤儿 Thread 一次（分页的）`log/prior`，加上被保持那一页的重请求；修复标记每个 Thread 两次写（开始、结束），都搭在已有的单元里。孤儿只出现在本机删过、之后又有新动静的 Thread 上。
- **链路被修复卡住时可见**（rev.9，m2）：入向记录的健康字段 `repairing: { threads, sinceMs }`（§4.9）：正在修复的 Thread 数与这一轮修复已持续的时间；持续超过 60 s 时同时计入告警 `replication.stalled{peer}`。
- 不变量 N38（§5）；N26 的「重新加入的 Host 收到被删 Thread 的历史」改由它验证。

### 4.6 应用与位置推进（rev.2：I3、I7；rev.3：I5、S2-C1）

- **go-back-N**：`live` 状态下，身份（`id`、`epoch`）与 `after` 都等于自己的位置才应用。
  - `upTo ≤ pos`：重复帧，忽略。
  - `catchup: true`、有缺口，或身份不同（`id` 或纪元与记下的不同）：丢弃整帧，进入 `paging`，从 `pos` 开始，用记下的身份请求，由发送方判断相容（rev.3，§4.4）。
- **批量 `holds`**（rev.7，I6；rev.8 改，M-3）：应用一页（或一帧、一块 `prior`、一个 `log/prior` 响应）之前，先查出其中已持有的事件：`SELECT event_id FROM events WHERE event_id IN (…)`。**rev.8：`IN` 的长度只取固定的 500、64、8、1**：把 id 列表依次切成 500 个一块，余下的切成 64、8、1 个一块。语句缓存（`store/core.ts` 32–47 行，上限 512 条，按 SQL 文本缓存）因此只多 4 条文本；rev.7 的可变长度 `IN` 每种长度一条文本，会把缓存冲掉。一页 500 个条目至多 1 + 7 + 7 + 7 条语句，通常 1–3 条。（也可以用 `json_each(?)` 一条语句传整个 JSON 数组；两者等价，实现时按 `perf-p99` 选快的。）命中的条目直接按 `consumed` 越过，**不记进 `seen`**（rev.8，M-3：`seen` 是 5 万项的集合，满了就整体截半，`daemon.ts` 约 5685–5687 行；引导时成千上万个已持有的 id 涌进去，会把真正有用的近期 id 挤掉，而这些 id 下一次再来仍由批量 `holds` 挡住），不调用 `recordEvent`；其余条目照常应用，`writeRecordedEvent` 入口的单条 `holds`（§3.4）仍在，挡住同一批里的重复。
  - 原因：引导时绝大多数行已经持有（协议 5 的第一次分页从 0 开始），逐条 `holds` 是每行一条语句；批量以后每页几条。
- **孤儿**（rev.8）：`fromRoot`、`fromChildPlain` 上，应用到第一个孤儿为止，位置停在它之前，先修复再重请求（§4.5）。`fromChildTls` 上孤儿照旧暂存、越过。
- **逐条应用**，结果按 §3.4 分类。
  - `entries` 里的可重试失败：停在这一条之前，位置推进到上一条的 `pos`（条目都带 `pos`，所以能精确定位）；2 s 后从这里分页。
  - `prior` 里的可重试失败：位置停在 `after`（§4.5）。
- **毒事件按 eventId 记**（rev.2，I7）：内存里一个 `eventId → 失败次数` 表和一个跳过集合。只有「其他异常」类（§3.4 的表）计数；同一 eventId 连续 5 次失败，就进跳过集合，之后再送来时不调用 `recordEvent`，直接按 `rejected(poison)` 越过。重启清空，最多再试 5 次。M4 的代价（毒事件让链路停约 10 s）不变。
  - `SQLITE_BUSY`、I/O、`stopped`、暂时性 `RpcError`、子 → Root 的 `pending_full` **永不**进跳过集合（rev.2，I3）。它们让链路停住重试，由健康告警暴露。
- 全部条目处理完，位置推进到 `upTo`。被过滤或越过的位置也算推进（§9 #17）。推进与应用在同一个同步步骤里完成。
- **rev.7（I4）：以下到本节末尾，关于 `replication.advance`、播种、`rejectedWhileAbsent` 与同页孤儿封顶的内容只属于阶段 1（协议 4 的拉补路径，代码在 `replication.ts` 与 `store/replication.ts`）。** 阶段 2 删掉 `origin_seq_max`、`advance` 与整个拉补路径（§3.7、§6）：日志位置推进到 `upTo` 就是全部的推进，越过的事件不再写任何东西。同页孤儿的问题在阶段 2 不存在：日志按发送方的 rowid 顺序（因果顺序）送达，明文子 Host 先送它持有的创建（§4.2）；Root → 子方向上 Thread 不存在的孤儿只会是被裁剪的 Thread，由 `log/prior` 补回（§4.5）。
- （阶段 1）越过（`rejected`、`consumed`）且带 `originSeq` 的事件调用 `replication.advance`，让 `lag()` 只在真缺口时非零。这种情况少，写入可以忽略。
  - rev.3（I5）；**rev.4 改**（C1）：**只在 Thread 在本机存在时调用**。`advance`（`store/replication.ts` 38–42 行；rev.5 更正行号，M-6）对没有 `origin_seq_max` 行的 `(Thread, origin)` 会插一行 `max_seq = 0`。对一个不存在或已删除的 Thread 调用，就凭空造出一行没有 Thread 的位置记录，墓碑删掉的 `origin_seq_max` 也会被它悄悄补回来。`rejected(orphan)`、`rejected(orphan_expired)` 因此不调用它；`rejected(tombstoned)` 在 Thread 未重建时同样不调用。
    - rev.3 的条件还有「且没有墓碑」。它让重建后的 Thread 永远不能 `advance`，与 §3.5 的序号下限合起来，就是 C1 的永久滞后。rev.4 去掉这一半：重建后的 Thread 在本机存在，它的 `origin_seq_max` 是真实位置（rev.5：本机 origin 来自重建时的播种，远端 origin 来自真实到达的行，§3.5），越过被拒的删除前旧行、或越过填不上的洞，都是正当的推进。rev.5 起远端 origin 的重建滞后正是靠这两处 `advance` 了结（§3.5），所以这个条件是阶段 1 正确性的一部分，不只是清理。「删掉的 `origin_seq_max` 被悄悄补回来」只在 Thread 不存在时才会发生，「Thread 在本机存在」这一条已经挡住它。
    - 阶段 1（协议 4）里有**两处**调用，都加这个条件（rev.4 补上第二处）：
      1. `replication.ts` 约 204 行：一页处理完后，对累计的 `advanced` 逐个 origin 调用。这一页里的事件不论是否应用都会累计；页处理完时 Thread 在本机仍不存在（全是孤儿或被拒的墓碑行），就跳过整页的 `advance`。
      2. `replication.ts` 218–219 行（rev.6，M-e 更正：rev.4、rev.5 写的 216 行是 `7c9fe1e` 之前的行号，那次修复在 205–207 行插了三行）：拉取结束时，对「对端已送完、本机填不上的洞」调用 `advance(max)`。同样只在 Thread 存在时调用。
    - 判断 Thread 存在用 `threads` 的一次主键读，**每页一次**（rev.6，M-e 更正），洞路径在循环结束后再读一次，只在拉补路径上。
    - **rev.6（I-1）：只有写库的 `advance` 受这个条件约束，内存游标总是推进。** 207 行把本页的 `advanced` 写回内存 `applied`（§1(i) 的修复），这一步不看 Thread 是否存在，否则不存在的 Thread 在一次拉取里又会反复取第一页。
      - 问题：写库被跳过以后，下一次比对仍然认为本机落后。场景：Root 删了 T（有墓碑），子 Host 上 T 仍然开着，子 Host 起源的行超过 500 条。子 Host 的 `askAhead` 每次碰到 T 都报告自己的 `maxSeq`；Root 上 T 没有 `origin_seq_max` 行，`behind`（`daemon.ts` 约 6408–6412 行）判为落后，约 6414–6420 行反向拉取 T 的**全部历史**，每行都被判 `tombstoned`、不写库，下一次碰到 T 再来一遍。
      - 做法：`Replication` 加一张内存表 `rejectedWhileAbsent: (thread, origin) → 序号`，记「Thread 在本机不存在时，拉补越过的最高序号」。页处理完、Thread 仍不存在时，对这一页的每个 `advanced[O]` 取较大值写进去（这时这一页的结果只能是 `rejected` 或 `staged`）。
      - 两处读它：`pullThread` 的起点取 `max(applied, rejectedWhileAbsent)`（174 行）；Root 比对的已到达位置 `held` 同样取较大值（约 6411–6412 行），所以同一段历史在这次运行里只拉一次。
      - 清除：这个 Thread 在本机**建起来时**删掉它的全部项；重启即空。表加上限（1 万项，满了丢最旧的）：丢一项只是多拉一次，不丢事件。
      - 为什么安全：这张表只让本机不再重拉已经判过的事件。`tombstoned` 是固定的判决：同一事件再送一次，`at`、`deleted_at` 与快照都不变（再次删除只会让 `deleted_at` 变大），结果相同；墓碑过期以后它变成 `orphan` 或 `orphan_expired`，Thread 不存在时同样被拒。会随时间变成可接受的只有孤儿，而孤儿只在 Thread 建起来以后才可接受，这时表项已被清除，拉补从写库的 `applied` 重新取，孤儿照常补上。
    - **rev.6（I-2）：同一页里先于创建排序的孤儿不得被越过。** 「Thread 存在」每页判断一次，判断的是**页处理完**时的状态。一页按 `at` 归并多个 origin（179–181 行）；明文链路上，D 的回复在 C 的创建之前排序（时钟偏差）时，回复先被判 `rejected(orphan)`，接着创建把 Thread 建起来，页处理完时 Thread 存在，200 行累计的 `advanced[D]` 包含这条回复的序号，204 行把它越过，之后再没有路径会去取它。今天的代码有同样的丢失（今天 Thread 不存在时静默不写，序号同样累计）。
      - 做法：用逐条应用的结果（§3.4；拉补路径的 `apply` 返回同一个结果）。页处理完、Thread 存在时，对每个有孤儿判决（`rejected(orphan)` 或 `rejected(orphan_expired)`，两者都只表示「当时 Thread 不存在」）的 origin O：`advanced[O]` 封顶为这一页里 O 最小的孤儿 `originSeq − 1`；这一页里 O 在封顶之后的事件不计入 201 行的 `held[O]`（否则 218 行的洞路径会按 `held` 越过孤儿）；并把 O 从 `done` 里移出。封顶后的值同时用于写库（204 行）和内存游标（207 行），下一轮从孤儿处重取；这时 Thread 已存在，孤儿照常存。
      - 终止：重取时 Thread 存在，同一事件不会再得到孤儿判决，所以每个孤儿至多让它的 origin 多一轮。页处理完时 Thread 仍不存在的，走上面 I-1 的路径，不封顶。TLS 链路上的孤儿是 `staged`，创建到达后由暂存重放，不封顶。

### 4.7 位置的持久化：搭下一个事务（**v16 改**，替代 2 s 独立写）

- 内存位置、纪元或 `priorCursor` 有变化、且距上次写入 ≥ 2 s 时，在**下一个最外层 `BEGIN` 之后**写一行 `log_received`（`epoch_n`、`epoch_run`、`pos`、`prior_cursor` 一起；rev.3 加 `prior_cursor`），做法与 Round 93 的导出水位 `flushMirrorCursor` 一样。`stop()` 时再写一次。
- **为什么安全**：最外层 `BEGIN` 时没有打开的事务。此刻内存位置覆盖的事件，要么已经提交，要么不写盘（`rejected`、`consumed`）。组提交失败是 fail-stop。所以磁盘上的位置只可能落后于已提交的事件，不会超前（v15 §9 #4）。纪元重置时位置变成 0，只会更落后。
- 崩溃后从较旧的位置重拉。已持有的事件由 `holds` 跳过，不写任何东西（§3.4，N22）；暂存的事件 `stage` 幂等。
- **rev.7（M8）的三处补充**：
  1. **dirty 标志在 `COMMIT` 之后才清。** 搭车写入的是这个事务里的一条语句，事务回滚它就没了。所以「已落盘」的记号（dirty 清零、上次写入时间）在这个事务的 after-commit 回调里更新；回滚时保持 dirty，下一个 `BEGIN` 再写。
  2. **每个 `(peer, mode)` 只留当前 `log_id` 的一行。** 位置随 `id` 变化（§4.4）换到新的 `log_id` 时，同一次搭车写里 `DELETE FROM log_received WHERE peer = ? AND mode = ? AND log_id <> ?`。表的大小因此是「对端数 × 用过的模式数」，不随对端换库的次数增长。
  3. **没有事务可搭时也要落盘。** 引导时整页都已持有、或者链路只收到只带位置的帧（§4.3）时，接收方自己不开事务，位置可能一直不落盘，崩溃后又从很早的位置重扫。所以：位置 dirty 且满足下面任一条件时，开一个只做这一次写入的最外层事务（`store.transaction`，NORMAL 同步，没有别的语句）：自上次落盘以来已应用 16 页；或 dirty 已超过 5 s 而期间没有任何 `BEGIN`。（rev.8，I-5：16 是待测的初值。它决定崩溃后至多重扫约 16 页，即约 16 × R 行，R 是一页 5 ms 实际扫过的行数；实现后按 `perf-p99` 量出的 R 复核，与 `N_POS` 一起写进交付报告。）安全性论证与搭车相同：这个事务开始时没有打开的事务，位置覆盖的事件要么已提交、要么不写盘。
- 同一行写入的还有 `own_origin`（§4.4），它与位置在同一个同步步骤里变化，所以磁盘上的组合总是某个时刻内存状态的快照。~~`prior_threads`~~ rev.8 删除：孤儿修复不持久化任何待补状态（§4.5）。
- **写的是内存记录，包括不在线的对端**（rev.8，I-4）：启动时 `log_received` 的每一行都读进内存；武装或 `mismatch` 重置改的是内存记录，搭车写入的也是内存记录，所以不在线对端的旧位置不会盖掉重置。
- **代价**：每个对端每 2 s 至多一行，通常不多一次提交；只有在没有任何事务可搭时，才每 16 页或每次空闲多一个单行事务。真正空闲（位置不动）时零写（N15）。

### 4.8 引导 = 位置 0（关 C4；**v16 改**：没有特殊路径）

- 没有 `(peerKey, logId)` 的位置，就当作 0。这覆盖协议 5 升级、换库（`logId` 变了）、新 Host 和明文转 TLS（`peerKey` 变了）。rev.2：从备份恢复的库同样重置为 0（§4.4）；rev.3：判断改由发送方对照 `log_epochs` 做，恢复以后又重启多次也能识别。纪元号用尽后的换号重建换了 `logId`，也走这里（§3.1）。
- 从 0 开始按相关性全量分页。接收方用 `holds` 跳过已持有的行，只读不写。墓碑和接收方的 `orphan_expired` 规则（§3.5）防止暂存表被挤满。rev.3：没有了发送方的视界过滤，升级前被接收方裁剪的 Thread 会复活一次，由下一次保留期扫描再删掉（§3.5）。
- 每个 `(peerKey, logId, mode, 纪元重置)` 只发生一次（rev.7：加 `mode`，角色互换后在新模式下再引导一次，§4.1）。
- **引导的成本**（rev.7，I6）：
  - 发送方：每页约 5 ms（§4.4；rev.8 删去 20,000 行的上限）。
  - 接收方：每页几条固定长度的批量 `holds`（§4.6），只写真正缺的行；没有 `advance`（阶段 2 已删，§3.7）。
  - 节奏：每条链路一页一往返、至多一个在途请求，两页之间让出主线程（§4.4）。几条链路同时引导时，每条各自按这个节奏，Root 主线程上任一时刻至多「链路数」个页在处理。
  - **不做「先送 id、再送内容」的两阶段协议**（评审提过）：它能省掉已持有行的 JSON 传输，但要多一种请求、多一份接收方状态。协议 5 的全量引导是一次性的（升级那一次，之后只在换库、角色互换、恢复时），并且已经按上面的节奏进行；为一次性的成本加一套长期存在的机制，不符合「技术债少」。

### 4.9 残余空洞与指标

- 日志自己能闭合缺口，所以**不再有拉补路径**。剩下的空洞只来自 `rejected`，而它们按定义拉了也补不上。
- **复制滞后改为按链路的日志滞后**（rev.7，I4、M7）。rev.6 的 `replication.lag` 是 `lag()`，读 `origin_seq_max`（`store/replication.ts` 119–124 行）。它有两个问题：删除后重建的 Thread 在阶段 2 会永远显示滞后（阶段 1 靠播种和拉补的 `advance` 了结，阶段 2 两者都没有）；并且为了这一个指标，每次插事件都要维护 `origin_seq_max`。阶段 2 删掉它（§3.7），改为每一端报告自己的链路：
  - **出向（本机是发送方）**，每条链路：`mode`、状态（`catchup`/`live`）、`sentUpTo`（`live` 时）、对端最近一次页请求的 `after`（对端确认过的位置），以及 `behind`：~~`catchup` 时数 rowid 大于该 `after` 的行，上限 100,000~~ **rev.8（M-5）：rowid 差的估计**，不数行。同一纪元内是 `nextRowid − 1 − after`；跨纪元时是「`after` 所在纪元的 `hi(k) − after`」加上「中间各纪元的 `hi − base`」加上「当前纪元的 `nextRowid − base`」（每个纪元一个整数，`log_epochs` 里有，§4.4），回滚空洞让它略偏大。rev.7 的 `COUNT` 在主线程上至多数 10 万行，而且数的是全部行、不只是相关的行；估计值零成本，含义写明是「对端还没确认的日志长度」。`live` 时为 0：每个已提交的相关行都已入队（N6）。
  - **入向（本机是接收方）**，**`log_received` 的每一个记录**（rev.8，M-5：包括当前不在线的对端，它们的状态显示为 `offline`，以及最近一次在线的时间）：`mode`、状态（`offline`/`idle`/`paging`/`live`）、`pos`、是否 `stalled`、是否正在孤儿修复（rev.9：`repairing: { threads, sinceMs }`，§4.5）、`ownOrigin` 是否在进行。另报全局的 `thread_repairs` 行数。
  - 稳态（N20）：每条出向链路 `live` 且 `behind = 0`，每条在线的入向链路 `live` 且没有 `stalled`、不在孤儿修复中。
  - `eventsMetrics().replicationLag`（`store.ts` 约 2007、2015 行）随之删除。
- `/api/health` 可见（`replication` 对象，今天由 `daemon.ts` 约 5939–5949 行的 `replicationHealth()` 给出）：
  - `replication.links`：上面的出向与入向链路表（rev.7，替代 `replication.lag`）。
  - 计数器：`replication.skipped{code}`、`replication.origin_seq_reused`、`replication.pending_expired`（rev.3，§3.4）、`afterCommitFailed`（§18 #8）。
  - 告警：`replication.stalled{peer}`（链路因可重试失败停住；阶段 2 起是链路状态，不再只是计数，§18 #8）、`replication.pending_full`。
  - 删除：`fanout`（`fanoutStats`，阶段 1 的两个扇出计数器，§6）。
- 空闲时复制没有定时器工作。只有一个 2 s 定时器：链路在线、处于 `paging`（或孤儿修复中，或上一次请求得到 `mismatch`），且没有在途请求时，才重发请求。`mode_mismatch` 不重试，直接关闭链路（rev.8，M-11）。

### 4.10 直连与离线

- 直连仍是 live-only 的尽力推送，不进日志，也不做追赶。
- **行为变化**：Root 离线期间，子 Host 不再从直连拉补（今天 `replicationPeer()` 会退到 `linkTable.firstOpen()`）。直连上丢掉的推送，等 Root 回来后由日志送达。
- `deliverReportToRoot`：Root 离线时照常抛 `report_pending`，但不再打 dirty 标记。重连后日志送达。

### 4.11 协议 5

- `PROTOCOL_VERSION = 5`；README 加「Upgrading to protocol 5」。所有 TUI 会话要再重启一次。
- 新增 `log/page`、`log/append`、`log/prior`（rev.7，I2；rev.8 改为孤儿修复用，§4.5）；`Peer` 新增 `handleSync` 和同步响应回调（§4.4），以及 `enqueueAfterCommit`（§3.2，rev.3）。`log/prior` 的处理函数同样用 `handleSync`、只读已提交的行。
- 删除 `thread/replication-state`、`thread/replication-hint`、`thread/replication-dirty`、`thread/events-since`，以及 `Methods.threadEventsSince`、`Methods.replicationState`、`Methods.replicationHint`（`protocol/src/index.ts` 约 1564、1571、1577 行；`thread/replication-dirty` 今天是字符串字面量，`daemon.ts` 约 4859、7174 行）。
- 删除特性标志 `ordered-replication-v1`（`protocol/src/version.ts` 9 行的 `FEATURES`）：它表示「有 `thread/events-since` 的处理函数」，协议 5 没有这个方法；协议版本已经把旧对端挡在外面，不需要新的特性标志。
- `thread/events` 只用于 live-only 事件。
- 客户端（Customer、UI、SSE）帧不变，只改版本号。

## 5. 不变量（每条都有对应的测试）

| # | 不变量 | 测试 |
| --- | --- | --- |
| N1 | 本次运行插入的每个 `events` 行的 rowid，大于此前任何一次打开日志可能发出过的 rowid，包括随 WAL 尾丢掉的 | `log-epoch.test.ts`：模拟丢尾。rev.2（MINOR 10）：在开纪元的 FULL 提交**之后**复制库文件**和 `-wal`**，再插入若干行，然后用副本替换并重开 → 新 rowid 大于丢掉的那些；连续两次「断电」。rev.3：`EPOCH = 2^32`；运行中纪元写满时换纪元（注入小 `EPOCH`） |
| N2 | 所有写 `events` 的路径都经同一个插入辅助函数，显式写 rowid，并进行表 | 同上：`appendEvent`、`importPage` 各插一行，rowid ≥ 基数；源码里 `INSERT INTO events` 只出现一次 |
| N3 | 提交钩子收到的行表恰好等于本次提交的行：savepoint 回滚、提交失败、整事务丢失之后，不含任何未提交的行 | `commit-journal.test.ts` |
| N4 | 日志帧只在 `COMMIT` 之后离开进程，并排在同组其他帧之后（rev.4，MINOR 6：**阶段 2**，阶段 1 的钩子不组帧） | `commit-journal.test.ts`（闸门顺序；钩子运行时 `grouped` 已清，帧经 `Peer.enqueueAfterCommit` 排在队尾，待发的批在它之前） |
| N5 | 对同一对端、同一 rowid 区间，页选出的条目 ⊇ 帧选出的条目；多出来的只有帧按 `via = 上行` 跳过的行，它们在接收方已经持有（rev.3，MINOR 3）。发送方不按视界过滤（rev.3，S2-C2）；rev.8（M-1）：本次提交里加入的 `(Thread, 对端)`，`rowid < since` 的行只出现在 `prior` 里，不同时作为条目 | `log-relevance.test.ts`：明文子 Host 经上行收到别的子 Host 起源的行；刚有新事件、`last_activity` 尚未写盘的 Thread 在页里不被跳过；rev.8：同一次提交里先写回复、再指派新 Host，回复只在 `prior` 里出现一次 |
| N6 | 对 `live` 对端，每个已提交的相关行恰好出现在一帧里；连续帧满足 `after(k+1) = upTo(k)`；rev.8（CRIT-1）：Thread 不在相关性缓存里时，提交钩子在 `COMMIT` 之后读一次 `thread_hosts` 并填缓存，不会因缓存淘汰而漏送 | `log-link.test.ts`：发布顺序与 rowid 顺序不同（`order.replaced` 与它触发的取消）；追加后未发布的替换；本地 `rootOnline` 仍为 false 时对端已 `live`；rev.8：**被淘汰的 Thread**：注入小的缓存上限（例如 4），子 Host C 参与 T，再写 5 个别的 Thread 把 T 挤出缓存，然后 Root 在 T 里写一个 Root 起源的回复 → C 收到它，且钩子只为 T 发了一次读 |
| N7 | 磁盘上的接收方位置永远 ≤ 已提交（或确定越过）的事件 | `log-crash.test.ts`：位置落后于已提交事件时重启，重拉，不重复写 |
| N8 | 位置只在 `stored`/`staged`/`consumed`/`rejected` 之后推进；可重试失败不推进；`prior` 失败停在 `after`；只有「其他异常」类按 eventId 连续 5 次后越过 | `replication-lost-push.test.ts`（改写） |
| N9 | `seen` 只含 `stored` 或已持有的事件；孤儿、拒绝、暂存的事件都不在其中；`orphanEvents` 已删除 | `causal-reorder.test.ts` 加明文版：跨两个子 Host，回复先于创建；`orphan-event-redelivery.test.ts` 保留 |
| N10 | `paging` 时丢弃所有 `log/append`；页响应按线路顺序同步应用；`done` 页与之后的实时帧在同一次冲刷里也不丢不重 | `log-link.test.ts`（含：页请求处理期间有组提交的微任务排队） |
| N11 | 在 `(after, upTo]` 里加入的 Thread，位置越过 `since` 之前，它的完整历史已经应用；`prior` 超过 1 MiB 时分块，位置停在 `since` 之前最后一个真实扫过的 rowid（rev.8，I-6；rev.7 及以前是 `since − 1`）；rev.7（M6）：提交钩子里一次提交的 `prior` 超过 64 KiB 就转 `catchup`，钩子读的字节不超过约 64 KiB | `log-join.test.ts`：已有 Thread 新指派到某子 Host；中途断开；3 MiB 的 `prior`；rev.7：100 KiB 的 `prior` 在实时提交里 → `catchup` 帧，由页送达 |
| N12 | 不回送：Root 从不把子 Host 起源的行发回给它；明文子 Host 不发 Root 起源的行 | `log-relevance.test.ts` |
| N13 | `deleteThreads` 同一事务写墓碑快照（在删 `origin_seq_max` 之前；rev.7：v6 起快照取自 `events`，在删 `events` 之前，§3.5）、删 `thread_hosts` 并清缓存；墓碑随视界裁剪 | `log-tombstone.test.ts` |
| N14 | 未知 Thread 中早于视界的非创建事件是 `rejected(orphan_expired)`；引导不增长 `pending_events`；rev.3：升级前被接收方裁剪的 Thread 至多复活一次，下一次保留期扫描删掉并写墓碑 | `log-bootstrap.test.ts`：协议 5 升级时有子 Host 停机期间的写入，且子 Host 没有 Root 起源的事件；接收方在升级前裁剪过的 Thread 复活后被下一次扫描删掉，之后的旧事件被墓碑拒绝 |
| N15 | 空闲 10 s：零帧（心跳除外）、零写；rev.7：位置不动时没有补写位置的单行事务（§4.7） | ~~`replication-idle.test.ts`（改写）~~ rev.7（M9）：这个文件不存在。今天的空闲测试是 `replication-cursor.test.ts` 的「goes idle after a live Order」（154 行）；它随 `replication-cursor` 一起改写，阶段 2 的版本放进新文件 `log-idle.test.ts`：一次实时 Order 之后，10 s 内两端零 `log/*` 帧、零页请求、`log_received` 与 `events` 零写 |
| N16 | 每条新连接从 `catchup`/`idle` 开始；非当前 `Peer` 的帧与页被忽略 | `uplink-superseded.test.ts`（改写） |
| N17 | 每个对端至多一个在途页请求；链路在线时，超时的页请求由定时器重试 | `log-link.test.ts` |
| N18 | `log_received` 每个对端每 2 s 至多一次写入，只搭现有事务，`stop()` 除外；rev.7（M8）：例外是没有事务可搭时（每 16 页、或 dirty 超过 5 s 无 `BEGIN`）的单行事务；dirty 只在 `COMMIT` 之后清零；每个 `(peer, mode)` 只有一行 | `log-crash.test.ts` 计语句；rev.7：搭车事务回滚后下一个 `BEGIN` 再写；引导全部已持有时每 16 页落盘一次，崩溃后从最近一次落盘处继续；对端换库后旧 `log_id` 的行被删 |
| N19 | `logId` 变化（换库）触发从 0 引导，不丢不重 | `log-bootstrap.test.ts` |
| N20 | ~~稳态下 `lag()` 为空~~ rev.7（I4）：稳态下每条出向链路 `live` 且 `behind = 0`，每条在线的入向链路 `live`、不 `stalled`、不在孤儿修复中（rev.8）；删除后重建的 Thread 不让任何链路显示滞后；`replication.skipped` 按 code 计数 | `log-link.test.ts`；rev.7：删除后重建 Thread，`replication.links` 仍是稳态；断开期间出向链路的 `behind` 等于对端位置之后的行数 |
| N21 | 相关性来自持久数据：Root 重启后、Agent 注册前，子 Host 仍收到指派给它的事件 | `log-relevance.test.ts`（阶段 1 下以扇出验证） |
| N22 | 已持有事件的重送无副作用：`holds` 命中就返回 `consumed`，只发这一条读语句，不写、不改 meta、不发布 | `held-redelivery.test.ts`：重启后（`seen` 为空）重送已持有的旧事件，计语句；`lastActivityAt` 不变 |
| N23 | 页响应和帧都带日志身份；相容当且仅当 `id` 相同且 `log_epochs[n_R].run == run_R`，由发送方判断；不相容回 `mismatch`，接收方把位置和 `priorCursor` 重置为 0 再请求，不按旧位置丢行（rev.3，S2-C1） | `log-identity.test.ts`：换库；用纪元提交之前的备份恢复发送方（同号不同 `run`）；用更早的备份恢复（纪元号更小）；rev.3：**恢复后重启两次再重连**（纪元号已超过接收方记的值）；运行中按需打开新纪元后帧的纪元变化 → 一次相容的页请求；rev.7（I1）：发送方还没有纪元（`log_epochs` 为空，含只有 v5 之前旧行的库）→ 响应不带纪元，接收方记「没有纪元」，之后不出现 `mismatch`；`after = 0` 带任意纪元都相容；发送方之后开了第一个纪元，接收方只多一次相容的页请求；注入一次 `mismatch` → 下一次请求在约 2 s 之后，不是立即 |
| N24 | 只有 `armLog()` 过的 Store 能打开日志、插入事件，否则插入抛出 `log_not_open`；只有持写租约的守护进程调用 `armLog()`；纪元在本次运行第一次插入事件的单元之前打开，从不写事件的运行不消耗纪元；纪元号用尽走换号重建（rev.3，I2） | 并入 N2 的 `log-epoch.test.ts`：未 `armLog` 的 Store 插入抛出；Supervisor 自带 Store 不改 `log_epochs`；启动后不写事件就退出 10 次，`log_epochs` 不增长；在事务体内调用 `ensureLogOpen()` 抛出（rev.4：日志已打开时也抛出）；注入小的纪元号上限 → 换号重建、新 `logId`，重建后第一次开纪元成功、`n = n₀ + 1`，rev.5（M-1）：`thread_hosts.since` 全部为 0；`MAX(n)` 在启动余量内 → 启动时重建；运行中 `n` 到上限 → fail-stop；rev.4（MINOR 2）：开纪元失败后连接回到 `synchronous = NORMAL`；`runAfterCommit` 里记录事件后不开第二个纪元；插入辅助函数在 `nextRowid ≥ base + EPOCH` 时抛出；表驱动核对每个插事件的入口在本单元第一个写之前调用 `ensureLogOpen()`（含 `daemon.ts` 约 4394 行的 `ownerDelivery.put`） |
| N25 | 事务内的相关性缓存未命中不会把未提交的 `thread_hosts` 行留在缓存里；阶段 1 扇出在 `COMMIT` 之前读到本事务的新增项 | `commit-journal.test.ts`：事务内新增后未命中读取再回滚，缓存不含该行；同组内指派后立即扇出 |
| N26 | 墓碑只拒绝删除时已存在的事件：`env.at ≤ deleted_at` **且**（无 `originSeq`，或快照里没有该 origin，或 `originSeq ≤ 快照`）；更新的事件照常存并重建 Thread；重建后本机的序号从快照之上开始；`prior` 的行不查墓碑（rev.3，I1、MINOR 6）；rev.7（I3）：`prior` 的行照常查墓碑，除非块里的 `joinAt > deleted_at`；`log/prior` 的行不查墓碑 | `log-tombstone.test.ts`：Root 裁剪后的 follow-up 重建 Thread，子 Host 收到；删除前的旧事件被拒；重建后的 Root 事件不被持有墓碑的对端拒绝；rev.3：旧版本子 Host 重建（序号从 1）不被拒；本机墓碑过期后重建不被对端拒；丢 WAL 尾后序号回落不被拒；重新加入的 Host 经 `prior` 收到被删 Thread 的历史（rev.7：改为经 `log/prior`，见 N38）；rev.7（I3）：接收方删过 T、之后从 0 引导，T 的加入点早于删除（`joinAt ≤ deleted_at`）→ T 不复活；加入点晚于删除 → 照常收到历史 |
| N27 | 校验失败的 `RpcError` 与确定性的存储冲突都是 `rejected(code)`；缺证据是 `staged`；未分类的 `RpcError` 重试、之后按毒事件越过；`SQLITE_BUSY`、I/O、`stopped`、接线不变量永不按毒事件越过；`closed` 永不是拒绝（rev.3，MINOR 2） | `record-classify.test.ts`：表驱动，枚举 `writeRecordedEvent` 可达的全部抛出点（含 `assignment ID conflict`、`event ID conflict`、`PendingEvents.validate`、`publication inside an open transaction`、`log_not_open`）；TLS 子 Host 的 `subthread.closed` 立即被拒、不停链路 |
| N28 | 提交钩子抛出时，行表被清空、缓存作废，（阶段 2）每个 `live` 对端转入 `catchup` 并收到 `catchup` 帧；之后不丢不重 | `commit-journal.test.ts`、`log-link.test.ts`：注入钩子异常 |
| N29 | rev.3（I4）：`origin_seq` 冲突时，列写 NULL、存储的 JSON 里也没有 `originSeq`，在同一条 `INSERT` 里；接收方按条目原样存 `originSeq`（NULL 也照存）；`nextOriginSeq` 只为本机 origin 调用 | `origin-seq-reuse.test.ts`：冲突行的列与 JSON 一致；rev.4（MINOR 3）：冲突后内存信封与缓存编码都没有 `originSeq`，阶段 1 扇出给子 Host 的帧里也没有；经日志转送后接收方存 NULL；收到不带序号的别人起源的事件不分配序号 |
| N30 | **（只属于阶段 1；rev.7：阶段 2 删掉 `advance` 与 `origin_seq_max`，这一条随拉补路径一起退役，测试按 §6 改写或删除）** rev.3（I5）；rev.4 改（C1）：`replication.advance` 只对本机存在的 Thread 调用（两处调用点都加，`replication.ts` 约 204、218–219 行，rev.6 更正）；拒绝的孤儿事件、以及未重建的墓碑 Thread 的事件不产生 `origin_seq_max` 行；有墓碑的 Thread 第一次插入时用墓碑给 `origin_seq_max` 播种，删除后重建的 Thread 不永久滞后；rev.5（C-1）：**只播本机 origin**，远端 origin 的位置只来自真实到达的行和拉补的越过，任何远端重建者的新事件都不会被播种遮住 | `log-tombstone.test.ts`、`causal-reorder.test.ts`：`rejected(orphan)`/`rejected(tombstoned)` 之后 `origin_seq_max` 没有该 Thread 的行；rev.4：R 删除后重建（第一行 `origin_seq = k + 1`），R 上 `lag()` 为空；同样持有墓碑的对端收到重建后的事件后，经一个拉补周期 `lag()` 为空（rev.5：远端不播种，不论两端快照是否相同）；重建后被拒的删除前旧行不留滞后；拉补循环在重建后不再对该 Thread 发请求；rev.5：播种后 `origin_seq_max` 只有本机 origin 的行（名字与 hostId 两个键）；**旧版子 Host 从 1 重建**：Root 持有墓碑（快照 `k` ≥ 3），子 Host 从 `origin_seq = 1` 重写这个 Thread，丢掉 `2..k` 中若干条的推送 → Root 拉补补齐，最终持有子 Host 重建后的每一行；同一场景在 Root 的墓碑先于子 Host 过期、子 Host 先于 Root 过期时各跑一次；rev.6（M-c）：这个场景**只限 Root 删过 T**，Root 从没删过 T 时旧行冲突存 NULL 序号，推送丢了就补不回来，见 §11；rev.6（I-1）：Root 删了 T、子 Host 上 T 开着且有 600 条子 Host 起源的行，`askAhead` 连续碰 T 两次，第二次 Root 不再发 `thread/events-since`；内存游标在 Thread 不存在时照样推进，一次拉取不反复取第一页；T 在 Root 上建起来以后表项清除；rev.6（I-2）：明文，C 起源的创建与 D 起源的回复在同一页、D 的回复按 `at` 排在前面（注入时钟偏差）→ Root 最终存下这条回复，`applied[D]` 不越过它；rev.6（M-d）：Thread 的第一行是远端事件、之后本机才写，本机 origin 照样播种、`lag()` 为空；远端事件的插入不产生本机 origin 的 `origin_seq_max` 行 |
| N31 | rev.3（I6）；rev.4 改（I-A）：暂存行按本机的 `staged_at` 过期（rev.5：`staged_at < now − min(7 d, retention)`；保留期开启时由保留期扫描做，关闭时由单独的每日定时器做），刷新不改 `staged_at`，`at` 很早的事件刚暂存不被删；删除后 `empty` 缓存失效；每行计数 `replication.pending_expired`；墓碑 Thread 中 `at ≤ deleted_at` 的孤儿是 `rejected(tombstoned)`，不暂存 | `pending-expiry.test.ts`：`at` 早于视界的事件暂存后立即扫描，不删；保留期关闭时定时器在 7 天后删；rev.5：保留期 90 天时暂存行在 7 天后删，保留期 3 天时在 3 天后删；刷新后 `staged_at` 不变；过期删空后下一次 `list` 返回空且不再查询 |
| N32 | rev.3（I3）：只有持写租约的守护进程把库迁到 v5；非租约 Store 在 v4 库上打开不迁移，照常工作；rev.4（MINOR 4）：非租约 Store 在空库上执行 v1–v4；v5 的回填按本机名字与 hostId 跳过本机 | `schema-v5.test.ts`：v4 库先由 CLI 打开（`user_version` 仍为 4），旧守护进程再写事件，新守护进程迁移后 `thread_hosts` 覆盖这些事件；rev.4：新建的 home 由 connector CLI 先打开，`user_version = 4`、表齐全；回填不含本机的行 |
| N33 | rev.3（MINOR 5）：`priorCursor` 随位置持久化；每次在 `prior` 送完之前断开，重连后从上次的块之后续传，总能送完 | `log-join.test.ts`：3 MiB 的 `prior`，每送一块就断开 |
| N34 | rev.3（MINOR 8）：`stored` 之后的发布、`acceptAgentFinal`、依赖重放抛出时只记日志，位置照常推进 | `record-classify.test.ts`：注入发布异常 |
| N35 | rev.4（I-B）：子 Host 当上 Root 时，回填在它第一次写之前覆盖它作为子 Host 期间写的全部 Thread；模式不变时启动不写 | `schema-v5.test.ts`：守护进程先以子 Host 运行并写事件（`threadHostsComplete` 被删），再以 Root 启动 → 这些 Thread 的参与者都在 `thread_hosts`；Root 连续启动两次，第二次不重跑回填 |
| N36 | rev.4（I-B、MINOR 5）：阶段 1 的扇出不少于今天：`thread_hosts` ∪ 行表 ∪ `registry` ∪ `meta.from.host` ∪ `parentHost`；按 `Peer` 对象去重，同一子 Host 以名字和 hostId 两个键出现时只收到一份；rev.5：`registry` 的理由是「路由之后、指派之前」与 `thread_hosts` 缺行，不再是换 Host（M-2、M-3、§3.3）；`childByHostId` 只删属于自己的项；`replicationHints` 的键能在 `children` 里查到 | `log-relevance.test.ts`（阶段 1 下以扇出验证）：TLS 子 Host 的 `thread_hosts` 行是 hostId、`registry` 里是名字，只收到一帧；`thread_hosts` 缺行时创建者 Host 仍由 `meta.from.host` 收到；rev.5：`order.routed` 提交之后、`order.assigned` 之前，目标的子 Host 收到 `order.routed`，`fanout.registry_only` 加 1；有指派以后同一目标不再让它增长；TLS 子 Host 重连（新连接先注册、旧连接后关闭）后按 hostId 扇出仍送到新连接；只经 `thread_hosts` 的 hostId 送达的子 Host 也收到提示帧；rev.6（M-a）：`order.routed` 之后、`order.assigned` 之前，`fanout.registry_assigned_no_row` 不增长；删掉某个已指派目标的 `thread_hosts` 行后，它加 1 |
| N37 | rev.7（C1）：接收方位置按 `(peerKey, logId, mode)` 存；没有这个模式的位置就从 0 开始；请求的 `mode` 与发送方的角色不符时回 `mode_mismatch`、位置不动；rev.8（M-11）：接收方收到 `mode_mismatch` 就关闭链路 | `log-role-swap.test.ts`：A 为 Root、B 为子 Host，A 写入大量与 B 无关的 Thread（B 的位置越过它们）；然后 B 以 Root 重启、A 改连 B → B 最终持有 A 起源的每一行；反方向同样（B 先为 Root，A 为子，A 当上 Root 后收到 B 起源、与它相关的每一行）；换模式后旧模式的行不被读取；rev.8：注入一次角色不一致 → 链路被关闭、重连后在正确的模式下继续 |
| N38 | rev.8（CRIT-2、I-2、I-3、M-8）：`fromRoot`、`fromChildPlain` 上接收方的位置永不越过孤儿：应用到第一个孤儿之前，对至多 8 个孤儿 Thread 发 `log/prior` 取 `rowid < before` 的全部历史（不按不回送规则排除接收方自己起源的行），应用后再从保持住的位置重请求；墓碑门控不放行的行是 `tombstoned`、早于视界的是 `orphan_expired`，都不是孤儿；历史仍建不起 Thread 的行按 `rejected(orphan)` 越过并计数 `replication.orphan_unresolved`；没有持久的待补状态；`fromChildTls` 孤儿照旧暂存 | `log-orphan.test.ts`：子 Host 裁剪 T（有墓碑）后又有 T 的新回复 → 最终持有 T 删除前的全部历史，包括它自己起源的回复，并且本机 `seq` 里历史排在新回复之前；墓碑已过期、v5 之前删除（没有墓碑）同样补齐；Root 是接收方（明文子 Host 发来回复）→ 取回 Root 自己起源的创建；修复途中崩溃 → 重启后同一孤儿再次触发、补完；修复途中 `mismatch` → 重新引导后同样补完；一页里 20 个孤儿 Thread → 三轮修完；发送方也没有创建 → 计数并越过、不再重试；删除前的旧行仍被墓碑拒绝、不触发修复；新建的 Thread 零 `log/prior` 请求；与 T 无关的对端请求 T 得到空响应；rev.9（CRIT-A）：**TLS 链路上子 Host 从 Root 收**：子 Host 裁剪 T 后，Root 送来 T 里一个 Agent 的 `order.replied`（有 `assignmentId`）和一个没有 `assignmentId` 的 `order.reported` → 两者都是 `orphan`（不暂存、不抛 `bad_identity`），位置停住，修复后都存下；rev.9（m1）：真正补不上的孤儿 Thread，同一连接上后续的行不再触发修复 |
| N39 | rev.7（I5、I7、M5、M11）；rev.8（I-1、I-5、M-4）：页扫描是一条语句，按时间预算（`PAGE_SCAN_MS`，时钟可注入）停下、返回至多 500 个条目；`upTo` 是扫过的最后一个真实 rowid，0 个条目的页也推进位置；`fromRoot` 的相关性只看 `since`，`since` 按页、按 Thread 缓存；`origin_host` 为 NULL 的旧行按 `COALESCE(origin_host, event_host_id, host)` 照常送出；`live` 发送方在 `sentUpTo` 落后本次提交末尾超过 `N_POS` 个 rowid 时发只带位置的帧；页扫描不改变相关性缓存 | `log-paging.test.ts`（注入每行前进 5 µs 的假时钟，一页恰好扫 1000 行）：对端只参与 1 个 Thread、日志里有 10 万行无关行 → 引导的页数 = 100 + 1；`live` 期间写 5000 行无关行后断开重连 → 至多 2 页就 `done`；计语句：每页一条扫描语句、每个不同 Thread 至多一次 `since` 探测、几条固定长度的批量 `holds`；扫描前后 LRU 内容不变；Round 86 之前没有 `origin_host` 的行被送出，`originHost` 取 `event_host_id` 或 `host` |
| N40 | rev.7（I6）；rev.8（M-3）：批量 `holds` 的 `IN` 长度只取 500、64、8、1；批量命中的 id 不进 `seen`；每条链路至多一个在途请求；阶段 2 的接收方不写任何 `advance` | `log-bootstrap.test.ts`：全部已持有的引导计语句、数语句缓存里不同的 `holds` 文本（≤ 4）；引导后 `seen` 的大小不随已持有行数增长；并发两条链路时各自至多一个在途请求 |
| N41 | rev.7（M10）：发送方收到证明「对端见过本机已没有的行」的请求（`id` 不同、纪元不在历史里、或 `after` 超过本机在该纪元的最大 rowid）时，武装本机起源恢复：所有入向位置置 0、`own_origin = 1`，这一轮分页带 `includeOwnOrigin` 直到 `done`；`fromChildTls` 的发送方忽略 `includeOwnOrigin`；rev.8（I-6、M-7）：情形 3 比的是 `hi(k)`（发出过的最高 rowid），删除最新行不误报；换号重建的旧 `logId`（`retiredLogIds`）不触发；`fromChildTls` 的入向记录不武装；恢复中再次武装不重置进度 | `log-identity.test.ts`：子 Host 丢掉 WAL 尾（已发给 Root 的若干行丢失）后重启 → 从 Root 要回这些行（序号已重用的存 NULL 序号）；子 Host 从备份恢复后重启两次再连 → 同样；丢库换新（新 `logId`）后沿用名字连回 → 要回本机起源的旧行；TLS 子 Host 上的 Root 丢尾 → Root 不接受子 Host 转回的 Root 起源行（§11）；全新 Host 不触发；rev.8：删除最新的 Thread 后重启、对端带着停在被删行上的位置重连 → 不武装；`prior` 截断的页之后重连 → 不武装；换号重建后对端带旧 `logId` → 不武装；恢复进行到一半时再收到一次触发请求 → 进度不回到 0 |
| N42 | rev.7（M1）：`fromChildTls` 只送 origin 等于本机 hostId 的行；收到的事件先查 `holds` 再做身份校验 | `log-relevance.test.ts`：明文转 TLS 的子 Host，明文时期的名字 origin 行不经 TLS 送出；Root 已持有、身份与当前链路不符的行在引导中是 `consumed`，不计 `bad_identity` |
| N43 | rev.7（I4、M7）：schema v6 没有 `origin_seq_max` 及其触发器部分；墓碑快照与 Root 的回填重跑改读 `events`，结果与 v5 相同 | `schema-v6.test.ts`：v5 → v6 迁移后表与触发器不在、`events_totals` 照常维护；删除与重建的快照、序号下限与 v5 下相同；子 Host 转 Root 的回填重跑覆盖相同的行 |
| N44 | rev.8（I-4）：页与 `log/prior` 的响应只在 `gen` 与 `after`（或 `threadId`、`cursor`）都与当前状态相符时才应用；重置（`mismatch`、武装）同时改内存记录并递增 `gen`，包括不在线的对端 | `log-identity.test.ts`：页请求在途时武装 → 迟到的响应被丢弃，位置保持 0；对端不在线时武装，随后一次无关的搭车写 → 磁盘上仍是重置后的值 |
| N46 | rev.9（CRIT-B）：Thread 有 `thread_repairs` 标记时，它的行在 `fromRoot`、`fromChildPlain` 上按孤儿处理；标记与第一块历史同单元写入、与最后一块同单元删除；对端没有更多历史时删除并计数；`deleteThreads` 删除它；重置时不删除而改挂（角色互换改 `mode`，换对端由新链路接手）；重连后主动续修；至多 1024 行 | `log-orphan.test.ts`：历史三块，**第一块（含创建）提交后崩溃** → 重启后 T 存在但带标记，被保持的孤儿行仍停住，修复重来，最终 T 的历史完整、本机 `seq` 顺序因果；第二块之后断开 → 重连后不等新行就续修完成；修复中本机删掉 T → 标记随之消失；修复中对端换 `logId` → 标记保留，从 0 引导时 T 的行触发修复，最终 T 齐全，**包括本机起源、被本机裁剪过的行**；修复中角色互换 → 标记改挂到新模式、在新模式下修完；4 MiB 预算让大历史分轮取完；`repairing` 在卡住时显示时长；rev.9 快检：修复中对端换 `logId`（新记录 `pos = 0`）后重连 → 不主动续修、标记保留，T 的下一行触发修复并补齐；`before = 1` 的空 `done` 不删标记；两条链路各有标记时，一条修完只删自己的、本连接不再因另一条的标记停住；标记超过 `min(7 d, retention)` 过期并计数 `repair_expired` |
| N45 | rev.8（I-6）：`log_epochs.hi` 记每个纪元发出过的最高 rowid：开下一个纪元时补写（若为空）、干净停机与换纪元时写、`deleteThreads` 时取较大值；rev.9（m5）：v6 迁移为每个已关闭的纪元填好 `hi` | `log-epoch.test.ts`：开纪元后崩溃再开 → 前一纪元的 `hi` 等于幸存的最大 rowid；删除最新行再崩溃 → `hi` 不下降 |

## 6. 删除清单

| 删除 | 阶段 | 由什么代替 |
| --- | --- | --- |
| `orphanEvents`、`rememberOrphan` 及其在 `writeRecordedEvent` 里的分支（Round 100 `fa529d1`） | 1 | 孤儿不进 `seen`（§3.4） |
| `deleteThreads` 里的 `clampTo` 钳制 | 1 | 单调 rowid |
| ~~`fanOutToChildren` 的 `registry` 查找~~ rev.3（MINOR 9）：阶段 1 **保留**，与 `thread_hosts` 取并集（§3.3）；阶段 2 随发布路径不再发落盘事件而退出，换 Host 的处理见 §12 #5。rev.5：Agent ID 绑定签发它的 Host，换 Host 不再发生（§12 #5 关闭）；阶段 1 保留它的理由改为「路由之后、指派之前」与 `thread_hosts` 缺行（§3.3），阶段 2 由 `prior` 覆盖 | 2 | `thread_hosts` 缓存 + `prior` |
| dirty 集：`backfill`、`markBackfill`（4 处）、`saveBackfill`；kv `replicationDirty`/`backfill`（schema v6 删键）及启动时读取它们的代码 | 2 | 子 → Root 日志从 Root 的位置续传 |
| `retryReplication`、`flushBackfill`（dirty 遍、`pullLagged` 遍、`askAhead` 遍）、`pullReplication` | 2 | 接收方驱动的分页 |
| `replication.ts` 整个文件：`Replication`、`pullThreads`、`pullThread`、按时间 k 路归并、`askAhead`、`pullLagged`、`persistentLag`、`PullSource` | 2 | 日志按发送方顺序送达，`prior` 补加入点之前的历史 |
| `store/replication.ts` 中的 `eventsSince`、`recentThreads`、`originsOf(Many)`、`appliedOf`、`reachedOf`；rev.7（I4、M3）：连同 `position()`（22–25 行，`replication.ts` 273 行在用）、`advance`（38–42 行）、`lag`（119–124 行） | 2 | 只保留已有的 `holds`（Round 97；rev.3 更正，MINOR 1），另加批量形式（§4.6）。~~保留 `position`、`advance`、`lag`（作指标）~~ rev.7：滞后改为按链路（§4.9） |
| `thread/replication-state` 处理函数（含反向拉取）、`Methods.replicationState` | 2 | 位置由接收方持有 |
| `thread/replication-hint`、`replicationHints`、`sendReplicationHints`、`replicationTouched` | 2 | 帧带 `after`，缺口由 go-back-N 发现 |
| `pullFromChild`、`pullFromChildren`、子 Host 的 `thread/replication-dirty`、`childPullSource`、`childForOrigin` | 2 | Root 作为接收方从子 Host 分页追赶 |
| `thread/events-since`、`eventsSincePage`、`replicationPeer` | 2 | 同上 |
| `onHostEvents` 的「单个失败只记日志」 | 2 | §3.4 的分类 + §4.6 |
| 发布路径向 Host 链路发落盘事件 | 2 | 提交钩子组帧 |
| `deliverReportToRoot` 与直连 relay 投递里的 `markBackfill` | 2 | 日志 |
| rev.7（I4、M7）：`origin_seq_max` 表；`EVENTS_TOTALS_AI` 里维护它的一半（`store.ts` 102–116 行）；`rebuildEventTotalsIfNeeded` 里清空与重建它的语句（约 1478、1484–1487 行）；`WITHOUT_ROWID_TABLES` 里的项（约 142 行）；`originSeqStart` 里的播种（约 1841–1843 行）；`deleteThreads` 里的 `delOriginSeqMax`（约 2449 行）；`eventsMetrics().replicationLag`（约 2007、2015 行）；Root 回填重跑对它的读（约 562 行） | 2 | schema v6 删表与重建触发器（§3.7）；墓碑快照与回填改读 `events`（§3.3、§3.5）；按链路的日志滞后（§4.9） |
| rev.7（M3）：`fanoutStats`（`daemon.ts` 约 557 行）及其两处累加（约 6324–6325 行）、`/api/health` 的 `replication.fanout`（约 5947 行）、`Store.hasAssignmentTo`（`store.ts` 1988 行，只有这一处调用） | 2 | 扇出随发布路径退出（上面 `registry` 一行）；心跳只按 `thread_hosts`（§3.2，M4） |
| rev.7（M3）：`new Replication(...)`（`daemon.ts` 约 789 行）与 `this.replication` 字段；`replicationTimer`（约 508、663–664、7930 行）；`replicationBusy`（约 509、4712–4725 行） | 2 | 只有 §4.9 的那个 2 s 重请求定时器 |
| rev.7（M3）：`Methods.threadEventsSince`、`Methods.replicationState`、`Methods.replicationHint`（`protocol/src/index.ts` 约 1558–1577 行，含注释）；特性标志 `ordered-replication-v1`（`protocol/src/version.ts` 9 行） | 2 | `log/*` 方法与协议版本 5（§4.11） |

保留：`pending_events` 因果暂存（ADR-0009）、`order/relay`（证明仍带创建事件）、直连实时推送、`events_totals` 及其触发器。~~`origin_seq_max` 及其触发器~~（rev.7 删除，见上）。

**随删除改写或删除的测试**（rev.7，M3；每一项都已对码确认存在）：
- `tests/replication-paging.test.ts`：测的是 `Replication` 类的分页，随 `replication.ts` 删除；「同一 origin 缺口超过一页」的意图由 N39 的 `log-paging.test.ts` 接替。
- `tests/log-tombstone.test.ts`：N30 的拉补场景直接 `new Replication(...)`（5、128、146、174 行），这几个用例随阶段 1 的拉补一起删除；墓碑判定、快照、`prior` 与 `log/prior` 的用例保留或改写（N13、N26、N38）。
- `tests/log-relevance.test.ts`：`replicationHealth().fanout` 的断言（约 92、105–111 行，`registryOnly`、`registryAssignedNoRow`）删除，N21、N36 改为对日志帧断言（阶段 2 没有扇出）。
- `tests/protocol-auth.test.ts`：29–35 行「advertises ordered replication…」的断言与注释删除；26 行 `PROTOCOL_VERSION` 改为 5。
- rev.8（M-6）补全，都已对码：
  - `tests/metrics.test.ts`：`/api/metrics` 的 `replicationLag`（17、119 行）。`/api/metrics` 路由（`server.ts` 约 564–570 行）返回 `daemon.eventAuthorityMetrics()` = `store.eventsMetrics()`，`replicationLag` 随 `origin_seq_max` 删除（§4.9），路由本身保留。
  - `tests/event-totals.test.ts`：对 `origin_seq_max` 的等价性检查（9、51 行）、`m.replicationLag`（61 行）、`store.replication.advance`（78 行）删除，`events_totals` 的部分保留。
  - `tests/without-rowid.test.ts`：表清单里的 `origin_seq_max`（12 行）与 `store.replication.originsOf`（77 行）删除。
  - `tests/schema-ladder.test.ts`：插入 `origin_seq_max` 并断言 `reachedOf`/`position`/`lag` 的用例（约 96–107 行）改为断言 v6 之后表不在。
  - `tests/schema-v5.test.ts`：表清单断言（约 138 行）在 v6 下要去掉 `origin_seq_max`（或改在 `schema-v6.test.ts` 断言）。
  - `scripts/stress-hosts.mjs`：`NAMED`（35–38 行）里的 `replication-paging`（删除）、`replication-cursor`（改写）换成新的 `log-*` 测试；`PATTERN`（39 行）加 `log-`；`TOUCHES`（40 行）里的 `replication` 换成链路层的新文件（例如 `log-`），否则改动链路层不会触发压测。
- 另见 §9 阶段 2 门禁的改写清单。

**代码量估计**（以实现后的 diff 为准）：
- 删除：`replication.ts` 229 行（rev.7 对码：现在是 294 行），`daemon.ts` 约 280 行，`store/replication.ts` 约 60 行（rev.7：删到只剩 `holds`，约 110 行），合计约 570 行；rev.7 另删 `origin_seq_max` 的维护、扇出计数器与特性标志，约再删 60 行。
- 新增：存储层约 270 行（rev.2 多了墓碑快照、错误分类、`holds` 预检、`openLog`；rev.3 的 `log_epochs`、按需打开、换号重建、暂存过期约再加 60 行；rev.4 的播种、暂存过期定时器、`childByHostId`、回填重跑标志约再加 30 行），链路层约 300 行（身份、`prior` 分块、`handleSync`），合计约 660 行（rev.4）。
- rev.7 新增：模式键、`log/prior`、只带位置的帧、页预算、本机起源恢复、按链路的滞后，链路层约再加 200 行。
- 净增约 90 行（rev.4；rev.3 估计约 60 行，rev.2 约为零）；rev.7 以后约 230 行。rev.5 的改动在这个估计的误差之内：播种多一个条件，墓碑集合换成带 `deleted_at` 的表，`childByHostId` 的删除加一个比较，加一个计数器。按 #319 的优先级，代码量不是这一设计的理由；理由是从三层补丁变成一套机制（§8.3）。

## 7. 前两次评审的追溯（v15 → v16）

### 7.1 CRITICAL → 关闭它的章节

| # | 问题 | 由哪里关闭 |
| --- | --- | --- |
| C1 | 帧来自发布调用而不是日志，`(after, upTo]` 里有从未发出的行 | §3.2（提交行表 + 提交钩子组帧，发布路径不再发落盘事件）；N3、N6 |
| C2 | 明文 Root 静默丢弃先于创建到达的回复，却推进了位置 | §4.2 明文子 → Root 送全部非 Root 起源的行（因果顺序）；§3.4 孤儿是 `rejected(orphan)`、不进 `seen`；§4.5 Root → 子 的 `prior`；N9 |
| C3 | 发送方断电后 `MAX(rowid)+1` 重用已发出的 rowid | §3.1 每次打开日志用 FULL 提交开新纪元；N1 |
| C4 | 引导时间窗与「从末尾开始」丢数据 | §4.8 没有位置即 0，全量分页；§3.5 防复活与防挤满；N14、N19 |
| R1 | 缓存在提交后才加入，组帧时漏掉新相关行 | §3.2 钩子第一步先并入缓存再组帧；§3.3 新增项随行表回滚；N5、N21 |
| R2 | 明文暂存做不到（`validate` 要求 `eventHostId`） | §4.2：明文不暂存，靠子 Host 的因果顺序；§3.4 |
| R3 | 全量扫描重送被裁剪的 Thread，挤满 `pending_events` | §3.5 墓碑 + 视界规则（早于视界的孤儿不暂存）；N13、N14 |
| R4 | 干净关停标记与 rowid 跳跃在 NORMAL 下不持久 | §3.1：不再有标记，纪元由 FULL 提交持久化，连续断电也成立；N1 |

### 7.2 IMPORTANT / MINOR

- I1 → §3.4（白名单错误码）。I2 → §3.4（明确结果）。
- I3 → §4.4（同步页响应 + `paging` 丢弃）。I4 → §4.5（`prior`）。
- I5、I6、I7 → §3.3。I8 → §3.1。I9 → §4.4。I10 → §4.1。
- M1 → §4.3、§4.4。M2 → §3.1。M3 → §8.2 的成本表。M4 → §4.6。M5 → §4.3。M6 → §6、§3.3、§3.1。M7 → §3.4。
- R5 → §3.2。R6 → §3.2。R7 → §3.2。R8 → 不再适用（§4.5 去掉了 `known` 列）。R9 → §4.3。R10 → §4.4。R11 → §3.1、§3.4。R12 → 不再适用（§4.4 去掉了帧缓存）。

### 7.3 v16 相对 v15 处置的改动

1. **C3/R4**：干净标记 + `floor += 2^32` → 每次启动无条件开新纪元（§3.1）。少一个标记、少一个 `stop()` 写、少一个 kv，并且不再依赖「上次是否干净」的判断。
2. **I3/R12**：接收方帧缓存（上限 256）→ 同步页响应 + `paging` 时丢弃（§4.4）。正确性依据是发送方在收到页请求时就切到 `catchup`。
3. **I4/R8**：`joined` 摘要 + `known` 列 + 部分索引改谓词 + `pullThread` → 帧和页带 `prior`，补洞义务由位置本身承载（§4.5）。`origin_seq_max` 不动；整个拉补路径可以删掉。
4. **C4**：`after: null` + 特殊引导 → 位置缺省为 0（§4.8）。
5. **位置落盘**：2 s 独立写 → 搭下一个事务的 `BEGIN`（§4.7）。少一次提交，安全性论证相同。
6. **R2 细化 / R3 补全**：明文子 Host 按「非 Root 起源」过滤，而不是「全部行」（§4.2）；为没有墓碑的升级前裁剪加了视界规则（§3.5）。

另外新发现并纳入一个现存缺陷：`seen` 在 `!meta` 丢弃之前就已写入（§3.4，N9）。

第三次评审的处置见 §13，第四次见 §14，阶段 1 rev.3 增量的评审见 §15，rev.4 增量的评审见 §16，rev.5 阶段 1 的评审见 §17，阶段 2 rev.6 的评审见 §19。

## 8. 备选方案与推荐

### 8.1 方案

**A. v16 日志传送（本文）。**

**B. 按 Thread 的版本向量 + 反熵摘要。**
- 保留每个 `(Thread, origin)` 的 `origin_seq` 与 `origin_seq_max`（今天已有）。推送照旧，相关性同样改读 `thread_hosts`。
- 把 dirty、`askAhead`、提示这些启发式，换成**完整的反熵**：每条链路两端各在内存里维护 256 桶摘要，桶值 = 该桶内相关 Thread 的 `H(threadId, [(origin, reached)])` 的异或，每次提交增量更新。
- 摘要变化时交换。桶不一致、且跨两轮仍不一致，就交换桶内 Thread 的向量，再按 `(Thread, origin)` 用 `thread/events-since` 拉取，按时间 k 路归并。

**C. 保留 L10-lite，加定点修复（协议 4 不变）。**
- 扇出改读 `thread_hosts`。
- 修 `seen` 先于 `!meta` 的缺陷。
- `onHostEvents` 按 §3.4 分类，可重试失败打 dirty 标记。
- 重连时 `askAhead` 改为按 `thread_hosts` 分页比较全部相关 Thread，而不是最近的 500 个。

（**D. 发送方出站队列 + 确认**，即每事件每对端一行 outbox，确认后删除：每次提交多 2×对端数条写，直接违反性能优先，不展开。）

### 8.2 比较

| 维度 | A 日志传送 | B 版本向量 + 反熵 | C L10-lite + 修复 |
| --- | --- | --- | --- |
| 不丢事件 | 可证明：位置只落后不超前（N7），缺口在帧到达时发现（N6），加入点前的历史由位置承载（N11），换库与恢复由身份识别（N23） | 可证明（摘要完整），但修复延迟 ≥ 两个交换周期；要求两端对「相关集合」的定义完全一致，否则某个桶永远不收敛 | 不可证明：只对比较过的 Thread 成立；补丁层每轮都在加新情况 |
| 因果顺序 | 发送方 rowid 顺序就是因果顺序；明文 Root 也不会收到孤儿 | 只在单个 Thread 内按时间归并；明文下依赖时钟，有孤儿就丢 | 同 B（今天的行为） |
| 崩溃安全 | 需要纪元（§3.1）；接收方位置搭事务 | 最强：位置由数据推出，不需要纪元 | 同 B |
| 引导 | 位置 0 全量分页，一次 | 天然：摘要不一致就下钻 | 有界集合之外的 Thread 靠运气 |
| 协议 / schema | 协议 5；schema v5（`thread_hosts`、墓碑）+ v6（`log_received`） | 协议 5（删 3 个方法，加摘要）；schema v5 加 `thread_hosts`、墓碑 | 协议 4 不变（不用再重启 TUI）；schema v5 加 `thread_hosts` |
| 代码 | 删约 570，加约 660（rev.4）；一套机制 | 删约 250（dirty、提示、比对），加约 300（摘要、桶下钻）；保留 `Replication` 229 行 | 加约 100，删约 0；三层补丁全部保留 |
| 每次提交的页数 | 发送方 +0 条语句；Root 每个 `(Thread, 非本机 Host)` 只写一次 `thread_hosts`；rowid varint 每个索引条目多约 3 字节（rev.3）；接收方每对端每 2 s 至多 1 行；赛跑拉取的 `advance` 写消失；rev.7：阶段 2 删掉 `origin_seq_max`，每次插事件少维护一个 B 树叶子（以 `gate:pages` 实测为准，§3.7） | 与今天相同，减去赛跑拉取 | 与今天相同（赛跑拉取仍在） |
| 实时帧 | 每次提交每对端一帧（与今天相同），帧头多约 100 B（身份 + origin 列） | 同今天 | 同今天 |
| 空闲 | 零帧、零写、零查询 | 零（摘要不变就不发），但流量下摘要持续变化，每周期都有交换 | 有活动的周期：每个子 Host 每 2 s 一次提示帧 + 一次比对请求；Root 每个 Thread 2 条查询 |
| 追赶（长时间断开） | 按 rowid 顺序扫，每页约 5 ms、至多 500 个条目，一个往返（rev.7；rev.8 只按时间）；已持有的行每页几条固定长度的批量读（rev.8） | 桶下钻，然后每个 `(Thread, origin)` 一个往返，`pullThreads` 逐个 Thread 串行 | 同 B，另加 dirty 遍 |
| 主线程（Root 的瓶颈） | 提交钩子在内存行表上过滤；页扫描只在追赶时发生；每个收到的新事件多一次 `holds` 主键读 | 每事件每对端一次哈希更新 | 每 2 s 每子 Host 最多约 2000 条查询 |

### 8.3 推荐：A（v16 日志传送）

按 #319 的优先级逐条说：

1. **性能**：只有 A 同时做到发送方每次提交零额外语句、空闲零流量、追赶是顺序扫描。C 在 Root 最忙的主线程上留着每 2 s 的逐 Thread 查询。B 的追赶是逐 Thread 往返，长时间断开后最慢。
2. **技术债**：A 删掉整个补丁层和 `Replication` 类，两个方向一套代码。B 删一半、换上另一套状态（摘要和桶下钻，外加一个「跨两轮」的去抖）。C 一点不删。
3. **算法**：A 的正确性来自两点：日志按发送方顺序，位置由接收方持有。不变量可以逐条写出并测试（§5）。B 的跨 origin 因果顺序依赖时钟。
4. **可维护性 / 代码量**：A 净增约 90 行（rev.4），但只剩一套机制；B 约净增 50 行；C 净增约 100 行。

**A 的风险**集中在两处：存储层的纪元与行表，以及链路层的状态机。三次评审的 10 个 CRITICAL 都出在这两处，或出在它们与既有行为（删除后重建、换库）的接缝上。rev.2 对第三次评审的两个 CRITICAL 仍然是收窄机制：墓碑从「按 Thread 一律拒绝」收窄为「按删除时的位置拒绝」；身份是每帧多两个字段，不是新状态机。rev.3 对第四次评审的两个 CRITICAL 同样如此：身份判断从接收方比较纪元号，改为发送方查一张只增的纪元历史表（`log_epochs`，每个纪元一行）；视界过滤直接删掉，接受一次性的复活。两处都是减少机制，而不是增加。并且**先交付存储层**。

**退路**：阶段 1 的内容（`thread_hosts` 扇出、§3.4 分类与 `seen` 修复、`holds`、墓碑、纪元、行表）恰好也是 C 需要的修复。如果下一次评审在链路层仍出现收敛不了的 CRITICAL，就停在阶段 1，按 C 补上重连时的全量 `askAhead`，协议不变。阶段 1 因此是无悔的一步。

**B 在什么条件下会更好**：如果多 Host 拓扑变成多个对等写者（不再只有 Root 中转），按链路的日志就不再自然。那时应改用 B。今天的拓扑是星形加 live-only 直连，A 更合适。

## 9. 分阶段交付（存储层先行）

**阶段 1：存储层**（协议 4，schema v5）。单独 spec 评审、单独合并、单独上线：

0. **前提**（rev.5；rev.6 改，M-b）：`pullThread` 的起点按轮更新（§1(i)），已由 `7c9fe1e` 修复。**它必须先发布到每一个 Host，任何 Host 才能运行阶段 1**，只合并不够：阶段 1 让远端 origin 的重建滞后交给拉补了结（§3.5），一个还没有这个修复的对端拉一个重建后的 Thread 时，会对 `k + 1..` 的行一直取第一页。所以 `7c9fe1e` 单独先发一个版本，阶段 1 在下一个版本里。
1. 纪元 rowid（§3.1）：`log_epochs`、`armLog()`（只有守护进程在写租约之后调用；rev.4 在这一步读墓碑集合）、按需打开的 `ensureLogOpen()` 及 rev.4 的五条加固、`EPOCH = 2^32`、纪元写满与纪元号用尽的处理（rev.3；rev.4：从 1 重新编号加种子行、启动时余量 16、运行中到上限 fail-stop；rev.5：重建时 `thread_hosts.since` 置 0）；统一的事件插入辅助函数；镜像滞后的纪元修正；删 `clampTo`。
2. 提交行表 + `onCommitted` 钩子（§3.2），异常安全。阶段 1 只用它更新相关性缓存，不组帧；`Peer.enqueueAfterCommit` 不在阶段 1（rev.4，MINOR 6）。
3. `thread_hosts`（只建表；`thread_hosts_host_since` 索引留给阶段 2 的 v6，§18 #15）+ 迁移阶梯回填（三个来源，跳过本机）+ 缓存（事务内未命中经行表填充）；`fanOutToChildren` 改读「缓存 ∪ 行表 ∪ `registry` 查到的目标当前 Host ∪ `meta.from.host` ∪ `parentHost`」，按 `Peer` 对象去重（§3.3；rev.3 保留 `registry`，MINOR 9；rev.4 保留后两个来源与 `childByHostId`，I-B、MINOR 5）；`threadHostsComplete` 标志与 Root 启动时的回填重跑（rev.4，I-B）；`childByHostId` 断开时按 `=== peer` 删、`replicationHints` 按 `peer.meta.host` 记、计数器 `fanout.registry_only`（rev.5）与 `fanout.registry_assigned_no_row`（rev.6，M-a）。
4. `recordEvent` 的类型化结果、错误分类与抛出点改造（rev.3 的修正表）、把已有的 `holds` 挪到入口作预检、`origin_seq` 冲突存 NULL 且 JSON、内存信封、缓存编码都去掉序号（rev.4）、`nextOriginSeq` 只为本机、孤儿不进 `seen` 并删 `orphanEvents`、按 `staged_at` 的暂存过期（rev.5：`now − min(7 d, retention)`）与保留期关闭时的单独定时器（rev.4）、提交后失败只记日志；`onHostEvents` 按结果记日志和计数（§3.4）。
5. 墓碑快照 + 按时间门控的判定（rev.3）+ 重建时的序号下限 + 重建时给 `origin_seq_max` 播种（rev.4，C1；rev.5 只播本机 origin，C-1）+ 内存墓碑带 `deleted_at`、`env.at > deleted_at` 时不读快照（rev.5，M-5）+ 接收方的 `orphan_expired` 规则（§3.5）；拉补路径两处 `advance` 只对本机存在的 Thread（§4.6，rev.4 改），内存游标总是推进、`rejectedWhileAbsent` 表、同一页孤儿的封顶（rev.6，I-1、I-2）；播种在 `nextOriginSeq` 里与下限一起做（rev.6，M-d）。在协议 4 下，它们同样阻止拉取复活已删除的 Thread，并且不挡删除后的 follow-up，包括新旧版本混跑期间旧版本子 Host 的重建。
6. schema v5（§3.6），只由持写租约的守护进程迁移（rev.3）；非租约 Store 仍执行 v1–v4，守护进程传本机名字（rev.4）；`pending_events.staged_at`（rev.4）。kv `replicationDirty`/`backfill` 保留。README 写明旧版 CLI 打不开 v5 的库。

阶段 1 的门禁：

- 测试 N1–N3、N9、N13、N14（`orphan_expired` 部分）、N21、N22、N24、N25、N26、N27（分类表与 `subthread.closed`）、N28（行表与缓存部分）；rev.3：N29、N30、N31、N32、N34；rev.4：N35、N36。N4 移到阶段 2（MINOR 6）。rev.5：N30 加「旧版子 Host 从 1 重建、推送丢失、Root 最终持有每一行」；§1(i) 的修复自带一个「同一 origin 缺口超过一页」的拉补测试，它是阶段 1 门禁的一部分。rev.6：N30 加 I-1、I-2、M-d 三组场景，并限定「旧版子 Host 从 1 重建」只在 Root 删过 T 时成立；N36 加 `fanout.registry_assigned_no_row`。
- schema v4 → v5 迁移：在 v4 库上回填 `thread_hosts`（含父 Order 来源），kv `replicationDirty` 仍在；CLI 先打开不迁移（N32）。
- `perf-p99 --pages` 480 单，与 main 交错：平均每提交页数不高于基线（Round 99：19.13；实现前按 Round 100 的 main 重测）的 +1%。这个门禁包含 rowid varint 变长和 `thread_hosts` 写入（关闭 v16 §12 #4 的取舍：门禁不放宽）。
- 全量测试。

**阶段 2：链路层**（协议 5，schema v6）。前提是阶段 1 已合并（已满足，§18）、对阶段 2 的独立评审 0 CRITICAL（rev.6 的阶段 2 评审有 1 个 CRITICAL，rev.7 已并入，见 §19），以及下面第 0 步的现场观察：

0. **切换前的现场观察**（rev.7，M9）：在运行阶段 1 代码的 Root 上，`fanout.registry_assigned_no_row` 必须为 0。阶段 2 删掉这个计数器（§6），所以只能在阶段 1 的版本上看：
   - 读法：每个以 Root 运行的 Host 上 `GET /api/health`，看 `replication.fanout.registryAssignedNoRow`（今天由 `daemon.ts` 约 5939–5949 行的 `replicationHealth()` 给出；只有 Root 扇出，子 Host 上恒为 0）。
   - 计数器只在内存里，重启清零，所以要同时看 `startedAt`：要求这次运行已连续运行至少 7 天，期间有真实负载（同一对象里的 `registryOnly > 0`，说明 `registry` 查找这条路径确实走过），并且 `registryAssignedNoRow = 0`。
   - 非零就说明 `thread_hosts` 的回填或写入规则有漏洞：阶段 2 只按 `thread_hosts` 选对端，这样的漏洞就是少送。先补规则与迁移（作为阶段 1 的修复发布），再重新观察。
   - 这一步由发布的人在切换前做一次，不是运行时的人工步骤；系统运行本身不依赖它。
1. **schema v6**（§3.7；rev.7 从第 5 步挪来，M2）：`log_received`（含 `mode`、`prior_cursor`、`own_origin`，rev.7；rev.8 删 `prior_threads`）、`log_epochs.hi`（rev.8；rev.9 迁移时填好已关闭的纪元）、`thread_repairs`（rev.9）、删 `origin_seq_max` 并重建插入触发器（rev.7）、删 kv `replicationDirty`/`backfill`。~~`thread_hosts_host_since` 索引~~ rev.7 不建（§3.3）。放在第一步，因为后面每一步都依赖它：位置表是链路状态机的持久部分；`origin_seq_max` 的删除决定了第 3 步的推进逻辑里没有 `advance`。
2. `log/page`、`log/append`、日志身份（含 rev.7 的「没有纪元」与 2 s 重请求）、相关性模式（rev.7；rev.8：`mode_mismatch` 关闭链路）、代号 `gen`（rev.8）、发送方与接收方状态机、`handleSync` 与同步页响应、一条语句的页扫描与预算、只带位置的帧（§4.1–§4.4）。
3. `prior` 与分块、`joinAt` 与墓碑（rev.7）、孤儿修复与 `log/prior`（rev.8）（§4.5）；位置推进、批量 `holds`、按 eventId 的毒事件（§4.6）；持久化（§4.7）；引导与节奏（§4.8）；本机起源恢复（rev.7，§4.4）。
4. 发布路径停止向 Host 链路发落盘事件；心跳只按 `thread_hosts`（rev.7，M4）；`holds` 挪到身份校验之前（rev.7，M1）。
5. 按 §6 删除阶段 2 的部分，**与 1–4 同一个版本发布、分开提交**：协议 5 已经去掉了那些方法，旧机制留着也没有对端可用。
6. 指标（§4.9，按链路的滞后）、README「Upgrading to protocol 5」。

阶段 2 的门禁：

- 第 0 步的现场观察已记录在交付报告里。
- 测试 N4（rev.4 从阶段 1 移来）、N5–N8、N10–N12、N14（复活一次的部分）、N15–N20、N23、N26（rev.7 的 `joinAt` 部分）、N27（不按毒事件越过的部分）、N28（链路部分）、N33（rev.3）；rev.7：N37–N43；rev.8：N44、N45，以及 N5、N6、N38–N41 的 rev.8 部分；rev.9：N46，以及 N38、N45 的 rev.9 部分。
- 交付报告写明（rev.8，I-5）：一页 5 ms 实际扫过的行数 R（`perf-p99`）、据此选定的 `N_POS` 与落盘间隔（16 页）、`json` 溢出链对页扫描的实际代价。
- 改写 `replication-lost-push`、`replication-cursor`（其中的空闲用例移入 `log-idle.test.ts`，N15）、`replication-position`、`direct-links`、`tls-child`、`tls-bootstrap`、`stop-during-replication`、`causal-reorder`、`uplink-superseded`、`e2e`；rev.7（M3）：另有 `replication-paging`（删除）、`log-tombstone`（N30 的 `Replication` 用例删除）、`log-relevance`（`fanout` 断言删除）、`protocol-auth`（特性标志与协议版本）；rev.8（M-6）：`metrics`、`event-totals`、`without-rowid`、`schema-ladder`、`schema-v5`，以及 `scripts/stress-hosts.mjs`，见 §6。
- 多 Host 压测：7 个文件 × 4 路并行 × 3 轮，与 main 交错对照，负载 < 40；降不下来就照跑，并在结论里标「负载下不可信」。
- `npm run gate:pages`（对 main 的确定性页数门禁）：平均每 Order 页数不得增加；rev.7 预期**下降**（删 `origin_seq_max`、不建 `thread_hosts_host_since`，§3.3、§3.7），实测的降幅写进交付报告。`perf-p99 --pages` 同上。
- 空闲 10 s 零帧零写。
- 门禁全套：typecheck、全量测试、`routing:eval`、`authority-drill`、web check 与 build、`test:release`。

**阶段 3（不在本文）**：L10b（`final-accepted` 只带引用），以及 relay 证明只带本目标的指派（v14 代码评审 #5 的 N² 体积问题）。

## 10. 验收补充

除 §5 的测试外，再加以下场景：

- 超过 1 MiB 的单个事件。
- 大提交拆帧。
- `prior` 很大的 Thread（3 MiB，分三块；第二块之后断开）。
- 明文转 TLS 后，名字与 hostId 混合的 origin；同一 Host 先按名字、后按 hostId 不写两行 `thread_hosts`。
- 被取代的子 `Peer`。
- 链路在线时页请求超时。
- 纪元写满（注入小 `EPOCH`）→ 运行中换纪元，链路多一次相容的页请求；纪元号用尽（注入小上限）→ 换号重建、新 `logId`、接收方从 0 引导（rev.3）。
- 空扫描（`after` 之后没有行）：`upTo = after`，`done = true`。
- `importPage` 导入的行经日志送出时，条目带正确的 `originHost`/`originSeq`。
- 子 Host 断电后重用 `origin_seq`：Root 存 NULL 序号并计数；反方向同样。
- Root 重启、`stopped` 期间收到的事件不推进位置。
- 镜像滞后在纪元跳过以后显示正常值。

## 11. 不做 / 已知行为

- 直连日志化：直连仍是 live-only。
- **明文转 TLS 时尚未送到 Root 的名字 origin 行**（rev.7，M1）：明文时期以 host 名为 origin 写下、在转 TLS 之前还没送到 Root 的行，TLS 链路不送（§4.2：只送 origin 等于 hostId 的行）；就算送，Root 的身份校验也会拒绝。这与 rev.6 的结果相同（rev.6 送了也是 `rejected(bad_identity)`），rev.7 只是不再浪费带宽和拒绝计数。转换前明文链路在线、追上了位置，就没有这样的行。
- `order/relay` 只带引用、L10b：留到阶段 3。
- **断电后重用 `origin_seq`**（rev.2 改写，两个方向）：子 Host 断电丢掉 WAL 尾后，可能把已经发给 Root 的序号再分给新事件；Root 断电同理，影响子 Host。接收方遇到 `(thread, origin, origin_seq)` 冲突、`event_id` 不同时，存这一行、序号写 NULL、计数 `replication.origin_seq_reused`（§3.4）。这一行之后不参与 `lag()` 与 `advance`。丢尾一端已经丢掉的那个原事件，不会从对端送回来：子 → Root（TLS）只送本机起源的行，Root → 子 不回送子 Host 起源的行。
  - **不回送的限制**（rev.7，M10）：按 §4.2 的相关性，日志从不把接收方自己起源的行送回给它（`fromRoot` 不回送子 Host 起源的行；`fromChildPlain` 不送 Root 起源的行；`fromChildTls` 只送子 Host 自己起源的行）。这在平时省带宽，但也意味着：一个 Host 丢掉了自己已经发出去的行（WAL 尾丢失、从备份恢复、丢库换机器），对端手里的副本在 rev.6 里永远不会回来。
  - **rev.7 的补救：本机起源恢复**（§4.4）。发送方从对端的请求里看出「对端见过我已经没有的行」（对端带着我的旧 `logId`、我历史里没有的纪元、或超过我在该纪元最大 rowid 的位置）时，自动把本机所有入向链路置 0、带 `includeOwnOrigin` 重新引导一轮，对端把我起源的行也送回来。不需要人：触发条件全部由已有的身份字段算出。丢掉的原事件因此回到本机；它的 `origin_seq` 若已被重用，按 §3.4 存 NULL 序号。
  - **仍然补不回来的两种**（另见下文 rev.8 的 M-10 条目：只经直连送出的行）：(1) 丢掉的行从没离开本机（没有任何对端持有）；(2) Root 丢掉的、只在 TLS 子 Host 上有副本的 Root 起源行：TLS 子 Host 不能为别人起源的事件作保，`fromChildTls` 忽略 `includeOwnOrigin`（§4.2），Root 的身份校验也会拒绝它们（`daemon.ts` 约 5955–5958 行）。Root 起源、与子 Host 相关的行通常只在那个子 Host 上另有副本，所以 Root 丢尾时这一部分仍会丢，与今天相同。
  - 代价：每次武装让本机每条入向链路（`fromChildTls` 除外）重新引导一次（§4.8 的节奏）。~~§4.4 列出了情形 3 的误报（位置停在本机后来删掉的纪元末行）~~ rev.9（m4）：rev.8 起情形 3 与 `log_epochs.hi` 比较、`prior` 截断取真实 rowid，这两种误报已不存在（§4.4）。
- **墓碑过期之后**（rev.3 改写）：保留期开启时墓碑随视界裁剪。本机墓碑裁剪以后才重建的 Thread，本机序号从 1 重新开始；对端若保留期更长、仍持有墓碑，按 rev.3 的时间门控，这些事件写于删除之后（`at > deleted_at`），照常存，不再被拒（rev.2 的 §12 #4 因此关闭）。重建后的序号可能与对端仍持有的旧行在 `origin_seq` 上冲突，走 §3.4 的 NULL 序号路径并计数。
- **墓碑判定依赖起源 Host 的时钟**（rev.3）：`env.at` 由起源 Host 打上，`deleted_at` 是本机时间。起源 Host 慢得超过「删除到重建」的间隔时，重建后的事件仍会被拒；快得超过「事件到删除」的间隔时，删除前的旧事件会被放进来，Thread 短暂复活，下一次保留期扫描再删掉。cafe 今天的其他判断（`noteHostSeen`、保留期）同样信任 Host 时钟，本文不引入时钟同步。
- **升级前删除、没有墓碑的 Thread**（rev.3 改写）：协议 5 的第一次引导会把它从对端复活一次。按保留期裁剪的，下一次保留期扫描自动再删并写墓碑（§3.5）；手工删除、仍在视界内的，需要再手工删一次。rev.2 用发送方的视界过滤挡前一种，rev.3 删掉了它（S2-C2）。
- **暂存行过期就丢**（rev.3；rev.4 改为按本机暂存时间；rev.5 上限 7 天）：暂存以后在本机等了 `min(7 d, 保留期)`、证据仍没到的事件被删掉并计数 `replication.pending_expired`，它的位置早已推进，不会重送。
- **`origin_seq` 冲突存 NULL 之后的两个罕见后果**（rev.4，MINOR 3）。两者都需要一次断电丢尾、并且丢掉的序号已经发出去，再被重用：
  - **阶段 1 混跑期间的旧版子 Host**：去掉序号的事件推给一个还没升级的 v4 子 Host，它按今天的 `reuseSeq ?? nextOriginSeq(threadId, origin)` 以别人的 origin 给它分一个本机编的序号。之后真正的起源事件带着这个序号到达时，在 `(thread, origin, origin_seq)` 上冲突，旧版本把它当作普通异常，链路按今天的方式停住重试，直到那个子 Host 升级（升级后按 §3.4 存 NULL）。
  - **`order/relay` 的证明不一致**：`recordRelayProof` 用 `canonicalJson` 比较证明里的事件与本机已存的同 id 事件（`daemon.ts` 约 6119–6121 行）。本机存的版本去掉了 `originSeq`，证明里的版本带着它，比较不等，抛 `RpcError("bad_assignment")`，这次 relay 被拒，调用方收到的错误与今天任何证明不一致时相同。不为它在比较里忽略 `originSeq`：那会让只差在序号上的不一致证明也通过，而证明比较的本意是「逐字节相同」。是否需要更宽的比较，等实现后看 `origin_seq_reused` 计数是否真的出现再定。
- **Root 从没删过的 Thread 被旧版子 Host 从 1 重建**（rev.6，M-c）：阶段 1 混跑期间，没有序号下限的旧版子 Host 删掉 T 又重建，新行从 `origin_seq = 1` 编号，而 Root 从没删过 T、仍持有这个子 Host 起源的旧行 `1..k`。新行在 Root 上撞 `(thread, origin, origin_seq)` 唯一索引，按 §3.4 存下、序号写 NULL。NULL 序号的行从不被拉补送出（`store/replication.ts` 51 行 `origin_seq > ?`），也不进 `lag()`，所以这样一行的推送丢了，就永远补不回来。这不是退化：今天这次插入直接抛出，事件被丢掉。子 Host 升级以后，重建的序号从快照之上开始（§3.5），不再冲突。N30 的「旧版子 Host 从 1 重建」只覆盖 Root 删过 T 的情形。
- ~~**重建后的滞后有一个看不到的情形**（rev.4，C1）~~ **rev.5 删除**：远端 origin 不再播种（§3.5，C-1），远端的洞都进 `lag()`，由拉补兜底。
- **`pending_full` 让子 → Root 链路停住**：直到暂存表排空。被暂存事件等的证据来自 Root 自己或别的子 Host 的链路，不来自这条停住的链路，所以会排空；告警 `replication.pending_full` 让人看见。
- **孤儿事件经多条链路到达**：不再被 `seen` 挡住，每次多一次 meta 查找和一次拒绝计数（§3.4）。
- Root 离线时不再经直连补拉（§4.10）。
- **孤儿修复依赖起源 Host 的时钟**（rev.8，M-9）：一个 Thread 在本机有墓碑时，删除之后的任何一条新行（`env.at > deleted_at`）都会触发孤儿修复，把这个 Thread 的**全部**历史取回、并跳过墓碑判定。如果这条「新行」其实写于删除之前、只是起源 Host 的时钟快得超过了「写到删」的间隔，被删的 Thread 就整个复活。保留期开启时下一次保留期扫描再删掉；保留期关闭、手工删除的，要再手工删一次。与 §3.5 的时钟条目同类，本文不引入时钟同步。
- **TLS 子 Host 送来的孤儿不修复**（rev.8，I-2）：Root 从 TLS 子 Host 收到所在 Thread 在 Root 上不存在的行（Root 裁剪过它）时，照旧暂存进 `pending_events`，位置越过，不发 `log/prior`：TLS 子 Host 给不出 Root 起源的创建（它只送本机起源的行，Root 的身份校验也不接受它转来的别人起源的行）。这些暂存行等不到创建，按 `staged_at` 过期（至多 7 天，§3.4）后删除并计数 `replication.pending_expired`。也就是说，Root 裁剪过的 Thread 里，TLS 子 Host 之后写的行不会在 Root 上重建这个 Thread。
- **两处补不上的历史**（rev.8，M-10）：
  - **阶段 1 期间已经重建的 Thread**：阶段 1（协议 4）里，接收方裁剪过、又被新的创建或 follow-up 重建的 Thread，在阶段 2 开始时已经存在，所以不会出现孤儿，删除前的历史不会被取回。同理，阶段 2 里一个 follow-up 的 `order.created` 是创建事件、不是孤儿，它在本机直接把 Thread 重建成只有这个 Order 的样子；本机自己裁剪掉的更早的 Order 不再取回（那是本机的保留期或手工删除选择丢掉的）。新的工作完整送达，缺的只是本机删过的旧历史。**rev.9（m3）补充**：重建以后，若对端又送来属于那些更早 Order 的事件（例如旧 Order 上迟到的回复或报告），Thread 已存在，它们不是孤儿；在 TLS 链路上它们缺 Order 的证据，被暂存（`missingAssignmentEvidence`，`daemon.ts` 约 5983–5990 行），等不到那个 Order 的创建，按 `staged_at` 至多 7 天后过期删除并计数 `replication.pending_expired`（§3.4）。
  - ~~**修复中途被重置**：标记随之清除，本机起源、又被本机裁剪的行补不回来~~ rev.9 已关闭：重置时修复标记改挂、不清除，修复照旧经 `log/prior` 完成（§4.5）。
  - **只经直连送出的行**：本机起源恢复（§4.4）只从日志的对端要回行。一个只经直连（live-only，不进日志，ADR-0004）送给某个 Host、而那个 Host 不是本机日志对端的行，本机丢了以后要不回来；它若之后经 Root 的日志转过（明文子 Host 把它送给了 Root），则由 Root 送回。

## 12. 未解决的问题

v16 的 §12 前四条已经关闭：`prior` 分块（§4.5）、`pending_full`（§3.4）、墓碑的保留（§3.5）、页数门禁的取舍（§9，门禁不放宽）。rev.2 的开放点 4（各 Host 保留期不同时的墓碑）在 rev.3 关闭，做法见 §14 I1。rev.5 关闭 #5（换 Host 的 Agent）。剩下：

1. **评审状态**（rev.3 改写；rev.5 更新阶段 1）。
   - 阶段 2：第四次评审有 2 个 CRITICAL，rev.3 已并入，还要一次 0 CRITICAL 的独立评审才能开始实现。
   - 阶段 1：第四次评审是 0 CRITICAL。rev.3 对阶段 1 的增量随后做了一次小范围的独立评审（rev.4），结果是 1 个 CRITICAL（C1，重建后永久滞后）、2 个 IMPORTANT、6 个 MINOR，全部并入（§15）。按 Round 99 的规则，C1 的修复（播种、`advance` 条件）是新机制，需要用户决定：阶段 1 按 rev.4 开始实现、由实现后的代码评审核对 rev.4 的增量；还是先对 rev.4 的增量（§15 列出的各节）再做一次小范围评审，拿到 0 CRITICAL 再开始。倾向前者：rev.4 的改动都是在已评审的机制上收窄或补一条语句，N30、N31、N35、N36 能在实现时直接验证。
   - **rev.5**：rev.4 的增量随后又做了一次独立评审，结果是 1 个 CRITICAL（C-1，播种遮住远端重建者的位置、事件丢失）和 5 个 MINOR，全部并入（§16）。rev.4 上面那句「倾向前者」因此不再成立：rev.4 的「只补一条语句」本身带出了一个 CRITICAL。rev.5 对 C-1 的修复是**收窄**（播种只留本机一个 origin，远端交回 rev.4 已经评审过的拉补越过路径），没有新机制。仍需用户决定：阶段 1 按 rev.5 开始实现，由实现后的代码评审核对 §16 的增量；还是先对 §16 列出的各节再做一次小范围评审。倾向**再评审一次**，范围只限 §3.5 的播种与墓碑内存表、§3.3 的 rev.5 条目、§3.4 的过期条件、§1(i)：连续两次增量评审都在播种这一处找到 CRITICAL，说明这一处的推理容易漏情形，而它的评审成本很小。
   - **rev.6**：rev.5 的阶段 1 随后又做了一次独立评审，结果是 **0 个 CRITICAL**、2 个 IMPORTANT、5 个 MINOR，全部并入（§17）。按 Round 99 的规则，阶段 1 按 rev.6 开始实现，§17 的增量由实现后的代码评审核对。
   - **rev.7**：阶段 1 已实现并合并（§18）。阶段 2 的独立评审有 1 个 CRITICAL（C1：接收方位置不记相关性模式，角色互换后永久跳行）、7 个 IMPORTANT、11 个 MINOR，全部并入（§19）。C1 的修复是在位置的键上加一列，不是新机制；但 I2（`log/prior`）和 M10（本机起源恢复）是新的协议面，所以按 Round 99 的规则，阶段 2 还要一次 0 CRITICAL 的独立评审，范围是 §19 列出的各节。
   - **rev.8**：rev.7 的阶段 2 又评审一次，结果是 2 个 CRITICAL、6 个 IMPORTANT、11 个 MINOR，全部并入（§20）。两个 CRITICAL 的修复都是**收窄**：CRIT-1 是提交钩子在缓存未命中时多读一次表（今天阶段 1 的扇出就是这样做的）；CRIT-2 是把 rev.7 新加的持久待补机制整个删掉，换成「位置不越过孤儿、可以重算」。阶段 2 仍需一次 0 CRITICAL 的独立评审，范围是 §20 列出的各节。
   - **rev.9**：对 rev.8 的窄范围复审有 2 个 CRITICAL、1 个 IMPORTANT、6 个 MINOR，全部并入（§21）。CRIT-A 是挪动一次判断的位置；CRIT-B 加一张小表 `thread_repairs`（只在修复进行中有行）。阶段 2 仍需一次 0 CRITICAL 的独立评审，范围是 §21 列出的各节。
   - 阶段 1 另有一个**上线前提**：§1(i) 的 `pullThread` 修复（`7c9fe1e`）先发布到每一个 Host（§9 第 0 步；rev.6 从「先合并」改为「先发布」，M-b）。
2. **页数门禁仍是估计值**：`thread_hosts` 写入（跳过本机之后）和 rowid varint 变长的实际页数，只能在实现后用 `perf-p99 --pages` 量出来。超出时的退路：把回填之外的 `origin_host` 行改为只在第一次出现时写（缓存已经能做到）。rev.3 已经把 `EPOCH` 缩到 2^32，但它只在前几个纪元给表键省 1 字节，索引条目里的 rowid 仍是 6 字节（§3.1），所以 varint 仍然没有退路；若单独它就超出 +1%，需要用户决定是否接受。
3. **`holds` 预检的主线程成本**：每个不在 `seen` 里的收到事件多一次主键读。预计可以忽略，但 Root 是主线程瓶颈，需要在多 Host 压测里确认。
4. ~~各 Host 保留期不同时的墓碑~~ **rev.3 关闭**：选第四次评审给出的做法 (c)，按时间门控的墓碑（§3.5，§14 I1）。
5. ~~**阶段 2 里换了 Host 的 Agent**（rev.3 新增，来自 MINOR 9）~~ **rev.5 关闭**：`b2a259b` 让 Agent ID 只在签发它的 Host 上恢复，别的 Host 收到这个 ID 会签发新 ID 并回 `resumeRefused: "not_issued_here"`，客户端立即改用新 ID（§3.3）。所以一个 Agent 不会以同一个 ID 出现在两个 Host 上，一个 Thread 里某个 agentId 的指派目标 Host 永不改变，「新 Host 收不到这个 Thread 的日志」的间隔不存在。不需要 (a) 的 `agent.relocated` 事件，也不需要 (b) 的前提。
   - 一个 Agent 在另一个 Host 上以新 ID 出现，就是另一个参与者：它要参与某个 Thread，必须经过新的路由和指派，`order.assigned` 写 `thread_hosts`，`prior` 送加入点之前的历史（§4.5）。
   - 升级前已经被别的 Host 接管的旧 ID（`b2a259b` 之前允许）：接管它的 Host 存了这个 ID 的证明，之后会继续恢复它。这类 ID 在旧 Host 上的旧指派，今天已经因为 `targetHostId` 与目标当前 Host 不等而失败（`daemon.ts` 约 4389、4440 行），新 Host 不需要那些 Thread 的日志。
   - rev.3 的两个可选做法（(a) 落盘的 `agent.relocated` 事件；(b) 接受间隔）都不再需要，记录见 §14 M9。

## 13. 第三次评审的处置（rev.2）

| # | 级别 | 发现 | 关闭它的章节 | 不变量 / 测试 |
| --- | --- | --- | --- | --- |
| C1 | CRITICAL | 墓碑按 Thread 一律拒绝，挡掉删除后 follow-up 重建 Thread 的合法事件 | §3.5 位置快照 `deleted_threads(thread_id, origin_host, max_seq, deleted_at)`；按 `originSeq ≤ 快照` 或 `at ≤ deleted_at` 拒绝（rev.3 改为时间门控，§14 I1）；重建后本机序号从快照之上开始 | N26、N13 |
| C2 | CRITICAL | `log/page` 不带日志身份，换库或恢复的库让接收方把新行当重复丢掉 | §4.4 请求带 `{id?, epoch?, after}`，响应和帧都带 `{id, epoch}`；§3.1 纪元加 `run`；§3.7 `log_received` 存纪元（rev.3 加 `log_epochs`，相容由发送方判断，§14 S2-C1） | N23 |
| I1 | IMPORTANT | 阶段 1 扇出在 `COMMIT` 之前运行，事务内未命中会把未提交状态填进缓存 | §3.3 扇出读「缓存 ∪ 行表」；事务内未命中的填充经行表，回滚丢弃 | N25 |
| I2 | IMPORTANT | 阶段 1 不能删 kv `replicationDirty`/`backfill`，协议 4 还在用 | §3.6 v5 保留；§3.7 v6 删键；§6 | §9 迁移测试 |
| I3 | IMPORTANT | 校验失败被当成可重试，`subthread.closed` 这样的必拒事件每条停链路约 10 s；BUSY/I/O 可能被当毒事件越过 | §3.4 错误分类表与抛出点改造；§4.6 只有「其他异常」类可越过 | N27、N8 |
| I4 | IMPORTANT | Supervisor 与 connector CLI 也打开 Store，会各开纪元 | §3.1 显式 `openLog()`，只由持写租约的守护进程调用；未打开时插入抛出；`n ≥ 2^17` fail-stop（rev.3 改为 `armLog()` + 按需打开、2^21 个纪元、用尽时换号重建，§14 I2） | N24（并入 N2 的测试） |
| I5 | IMPORTANT | 断电后两个方向都会重用 `origin_seq` | §3.4 冲突时存 NULL 序号并计数；§11 改写为两个方向 | §10 |
| I6 | IMPORTANT | 已持有事件的重送有副作用（`seen` 重启后为空；`updateMeta` 会把 `lastActivityAt` 往回改） | §3.4 `holds` 预检 → `consumed`，不写、不发布 | N22 |
| I7 | IMPORTANT | `prior` 失败时「推进到上一条 `pos`」无意义；毒事件按位置记不住 `prior` 里的事件 | §4.5 `prior` 失败停在 `after`；§4.6 按 eventId 的跳过集合 | N8 |
| M1 | MINOR | `Peer.receive` 先 `await` 再 `respond`，同步切实时的论证不成立 | §4.4 `handleSync` 同步 `reply`；§4.11 | N10 |
| M2 | MINOR | `commitGroup` 在 `COMMIT` 前清 `grouped`，钩子的帧会绕过闸门；钩子异常未处理 | §3.2 显式 `outboundGate.defer`；钩子异常清行表、作废缓存、对端转 `catchup` | N4、N28 |
| M3 | MINOR | 空扫描的 `upTo` 与 `done` 判定 | §4.4 `upTo = max(after, 最后扫过的)`；`LIMIT 501` | §10 |
| M4 | MINOR | 纪元跳过后镜像滞后显示约 2^36；rowid varint 变长 | §3.1 滞后按纪元计算；两者都计入 +1% 门禁（§9） | §10、§9 |
| M5 | MINOR | `thread_hosts` 写本机是浪费；只查一个键会写重复行 | §3.3 跳过本机；名字与 hostId 两个键都查 | §10 |
| M6 | MINOR | 「第一次解析出父 Order」只在每个进程里成立 | §3.3 回填父 Order 来源，并且每个事件都确保这一行（缓存命中不发语句） | §9 迁移测试 |
| M7 | MINOR | 引导会复活升级前被裁剪的 Thread | §3.5、§4.2 接收方在 `log/page` 带 `horizon`，发送方跳过 `last_activity` 更早的 Thread（**rev.3 撤销**，§14 S2-C2） | N14 |
| M8 | MINOR | `importPage` 的行 JSON 里没有 `originHost`/`originSeq` | §3.2 行表取列；§4.3 条目显式带两列 | §10 |
| M9 | MINOR | §1(a)/§3.4 没有反映 `orphanEvents` | §1(a) 更新现状；§3.4 阶段 1 用「孤儿不进 `seen`」替换，§6 删除 | N9 |
| M10 | MINOR | N1 的测试要在纪元提交之后连 `-wal` 一起复制 | §5 N1 | N1 |
| 开放点 1 | 用户决定 | `prior` 超过 `maxPayload` | §4.5 分块：帧转 `catchup`，页带 `priorCursor`、`upTo = since − 1`；不设 Thread 大小上限 | N11 |
| 开放点 2 | 用户决定 | `pending_full` | §3.4 子 → Root 重试不越过；Root → 子 计数越过；两向告警；不驱逐 | N27 |
| 开放点 3 | 用户决定 | 墓碑无上限 | §3.5 保留期关闭时无上限，开启时按视界裁剪 | N13 |
| 开放点 4 | 用户决定 | +1% 页数门禁 | §9 门禁不放宽，包含 M4 与 M5 | §9 |

**与评审建议不同的地方**（三处，都是在建议之上补一步，理由如下）：

1. **C1：重建后本机序号的下限。** 只按建议做快照，`deleteThreads` 删掉 `events` 以后 `nextOriginSeq` 回到 1，重建后本机写的事件序号 ≤ 快照，会被所有持有墓碑的对端拒绝，恰好重现 C1。所以 `nextOriginSeq` 在 `MAX` 为 0 且有墓碑时从快照之上开始（§3.5）。墓碑判定另加内存 id 集合，让没有墓碑的常见路径零语句。
2. **C2：纪元带 `run`。** 只比纪元号，挡不住「用纪元提交之前的备份恢复」：恢复后重新打开得到的纪元号，与接收方见过的最大值相同，rowid 却重新从同一个基数开始。`run` 是每次 `openLog()` 生成的随机数，同号不同 `run` 也重置（§3.1、§4.4）。另外发送方在身份不相容时回 `mismatch` 而不扫描，省掉一页白扫。
3. **I3：暂时性 `RpcError`。** 「每个 `RpcError` 都是 `rejected`」会把 `daemon_draining`、`thread_busy`、`unavailable` 这类「稍后再试」的错误变成永久丢弃。它们单列为重试、永不越过（§3.4）。表驱动测试保证这条路径上新加的 code 必须被分类。

## 14. 第四次评审的处置（rev.3）

结论：阶段 1 有 0 个 CRITICAL，阶段 2 有 2 个 CRITICAL。

| # | 级别 | 发现 | 关闭它的章节 | 不变量 / 测试 |
| --- | --- | --- | --- | --- |
| S2-C1 | CRITICAL（阶段 2） | 日志身份没有纪元历史：恢复后的发送方在重连前又重启一次，纪元号超过接收方记的值，接收方按「`n` 更小」判为相容，跳过恢复后的分支在相同 rowid 区间里的行 | §3.1 `log_epochs(n INTEGER PRIMARY KEY, run TEXT) WITHOUT ROWID`，开纪元时在同一个 FULL 事务里追加；§4.4 相容当且仅当 `log_epochs[n_R].run == run_R`，由发送方判断，否则 `mismatch`，接收方重置为 0；接收方不再自己比较纪元号；§3.6 v5 建表，替代 kv `logEpoch` | N23（加「恢复、重启两次、再重连」） |
| S2-C2 | CRITICAL（阶段 2） | 发送方的视界过滤（rev.2 MINOR 7）丢掉接收方仍需要的行：`last_activity` 落后（`scheduleMeta` 150 ms）且会往回走（`daemon.ts` 约 6163 行） | §3.5、§4.2、§4.4 删除发送方过滤和 `log/page` 的 `horizon`，N5 按构造成立；接受升级前被裁剪 Thread 的一次性复活，由下一次保留期扫描再删并写墓碑；若要阻止复活，判断放在接收方（本文不做） | N5、N14 |
| I1 | IMPORTANT（阶段 1 门禁；rev.2 开放点 4） | 墓碑在三种情形下仍误拒：阶段 1 新旧版本混跑（旧子 Host 重建从 `origin_seq = 1` 开始）、墓碑在重建前过期、WAL 尾丢失 | §3.5 选做法 (c) 按时间门控：只在 `env.at ≤ deleted_at` **且**（无 `originSeq` 或快照里没有该 origin 或 `originSeq ≤ 快照`）时拒绝；保留 `nextOriginSeq` 下限；不加 `self_floor`；§12 #4 关闭 | N26 |
| I2 | IMPORTANT | 每次启动开一个纪元，崩溃循环约 15 天用完 2^17 | §3.1 按需打开（`armLog()` + 插事件入口在单元之前调 `ensureLogOpen()`）；`EPOCH = 2^32`，2^21 个纪元；纪元写满在运行中换纪元；纪元号用尽做换号重建（新 `logId`） | N1、N24、§10 |
| I3 | IMPORTANT | v5 回填可能由 CLI 的 Store 执行（`connector.ts` 170/184），旧守护进程之后的写入缺 `thread_hosts` | §3.6 选第一种：只有持写租约的守护进程迁移，非租约 Store `migrate: false`，在 v4 上不迁移照常打开 | N32 |
| I4 | IMPORTANT | 冲突时存 NULL 序号，JSON 里却已盖上 `originSeq`（`store.ts` 1346–1351） | §3.4 同一条 `INSERT` 里 JSON 也去掉 `originSeq`；接收方按条目原样存（NULL 照存）；`nextOriginSeq` 只为本机 | N29 |
| I5 | IMPORTANT | `replication.advance` 会为不存在或已删除的 Thread 造出 `origin_seq_max` 行 | §4.6 只对本机存在且无墓碑的 Thread 调用；阶段 1 的拉补路径（`replication.ts` 198–205）同样加条件 | N30 |
| I6 | IMPORTANT | `pending_events` 永不过期 | §3.4 保留期扫描删 `at < horizon` 的暂存行，保留期关闭时 7 天，计数 `replication.pending_expired`；墓碑 Thread 中 `at ≤ deleted_at` 的孤儿是 `rejected(tombstoned)`，不暂存 | N31 |
| I7 | IMPORTANT | `lastActivityAt` 会往回走（`daemon.ts` 约 6163） | §1(h) 记为现存缺陷，本轮另一项改动在代码里改成 `max(旧值, env.at)`，`contentActivityAt` 同样；本文当作前提 | 由那项改动自带测试 |
| M1 | MINOR | `holds` 早已存在 | §3.4、§6、§9 改为「已有的 `holds`」（`store/replication.ts` 79 行，`replication.ts` 198 行在用） | — |
| M2 | MINOR | 错误分类：不可达的 code、`closed`、漏掉的抛出点、未分类 `RpcError` 的默认 | §3.4 删去 `stale_order`/`unknown_parent`/`daemon_draining`/`thread_busy`/`unavailable` 与「暂时性」一行；`closed` 不进拒绝列表；新增确定性存储冲突一行与接线不变量一行；未分类 `RpcError` 重试后按毒事件越过 | N27 |
| M3 | MINOR | 明文帧跳过 `via = 上行` 的行，页做不到，N5「相同」不成立 | §4.2、§5 N5 改为「页 ⊇ 帧，多出的行已持有」 | N5 |
| M4 | MINOR | 插事件的测试辅助函数要不要 `openLog()` | §3.1：测试 Store 工厂调 `armLog()`，经守护进程入口的由按需打开覆盖；直接调 `appendEvent`/`importPage` 的辅助函数自己调 `ensureLogOpen()`，漏调就抛 `log_not_open` | N24 |
| M5 | MINOR | `priorCursor` 只在内存里，大 `prior` 可能重连活锁 | §3.7 `log_received.prior_cursor`；§4.5、§4.7 随位置持久化 | N33 |
| M6 | MINOR | 重新加入时墓碑会拒绝 `prior` | §3.5、§4.5 `prior` 的行不查墓碑 | N26 |
| M7 | MINOR | 提交钩子入队日志帧要用的 `Peer` 接口是私有的；与待发 `notifyBatched` 批的顺序没定 | §3.2 新增 `Peer.enqueueAfterCommit`：先把待发批经 `defer` 追加，再追加日志帧，都不看 `held()`；§4.3、§4.11 | N4 |
| M8 | MINOR | 提交后的失败（发布、`acceptAgentFinal`、依赖重放）若重试，会命中 `holds` → `consumed`，依赖被跳过 | §3.4 只记日志和计数，不重试 | N34 |
| M9 | MINOR | 阶段 1 扇出改读 `thread_hosts` 会丢掉今天按 `registry` 跟随换 Host 的 Agent（`daemon.ts` 6067–6080） | §3.3 选「扇出取并集，保留 `registry` 查找」；§6 改为阶段 1 不删；阶段 2 的处理留作 §12 #5（rev.5：Agent ID 绑定签发它的 Host，§12 #5 关闭；`registry` 在阶段 1 仍保留，理由改为「路由之后、指派之前」与 `thread_hosts` 缺行，§16 B） | N21、§10 |

**与评审建议不同或有补充的地方**：

1. **I2：「在第一个插事件的 `BEGIN` 之前」怎样做到。** `BEGIN` 事先不知道之后会不会插事件，而 SQLite 不允许在事务内改 `synchronous`，所以开纪元的 FULL 提交不能挪进事件所在的事务。rev.3 让插事件的入口在打开或加入单元之前声明（`ensureLogOpen()`），沿用 `durably()` 已有的「在组的两个单元之间先提交这个组」；在事务体内调用就抛出。
2. **I2：`EPOCH = 2^32` 对 varint 的帮助比评审说的小。** 表 B 树的键在 `n ≤ 7` 时从 6 字节降到 5 字节，之后同样是 6 字节；索引条目里的 rowid 是记录格式的整数，[2^31, 2^47) 都占 6 字节，没有改善（§3.1）。采用 2^32 的主要理由是纪元数量（2^21），不是页数。
3. **I2：纪元号用尽改为换号重建，不再 fail-stop。** 需要重新编号 `events` 和换算镜像、搜索的水位（它们是唯一记 rowid 的地方，搜索索引按 `event_id` 关联）。接收方看到新 `logId` 从 0 引导一次。
4. **I1：时间门控依赖起源 Host 的时钟。** 评审没有提。时钟偏差大于「删除到重建」或「事件到删除」的间隔时，仍会误拒或短暂复活（§11）。不引入时钟同步，理由是 cafe 的其他判断已经信任 Host 时钟。
5. **I1：为什么不选 (a) 或 (b)。**
   - (b)「要求各 Host 保留期一致」无法强制：保留期是每个 Host 自己的配置，可以经 HTTP 修改，默认关闭，网络里没有一个地方能检查或强制它们一致。
   - (a)「墓碑裁剪时把各 origin 的序号下限留在一张不随视界裁剪的小表里」无限增长（每个删过的 Thread 每个 origin 一行，永远不删），而且仍然挡不住 WAL 尾丢失（丢掉的可能正是那一行）和新旧版本混跑（旧版本根本不写这张表）。
6. **M7：行号。** 评审给的 `peer.ts` 200–215 行不对；`peer.ts` 只有 197 行，`send`/`transmit`/`sendNow` 在 176–192 行。结论不变：三者都是私有的，`transmit` 只在 `held()` 时 `defer`。
7. **M9：选并集而不是「换 Host 时更新 `thread_hosts`」。** 换 Host 在 Root 上只是内存 `registry` 的变化，没有落盘事件，在事件事务之外写 `thread_hosts`，`since` 没有对应的日志位置。阶段 2 不能用 `registry`，所以把阶段 2 的处理列为开放点（§12 #5），而不是在这里假装解决。

## 15. 阶段 1 rev.3 增量评审的处置（rev.4）

结论：1 个 CRITICAL、2 个 IMPORTANT、6 个 MINOR，全部在阶段 1。

| # | 级别 | 发现 | 关闭它的章节 | 不变量 / 测试 |
| --- | --- | --- | --- | --- |
| C1 | CRITICAL（rev.5 收窄，见 §16 C-1） | 删除后重建的 Thread 永远滞后：序号下限让第一行是 `k + 1`，触发器只在 `origin_seq = 1` 时设 `applied = 1`（`store.ts` 59–67），`lag()` 永远报告 `(k + 1, 0)`；rev.3 又禁止对墓碑 Thread `advance`，协议 4 的拉补循环在 Root 主线程上每 2 s 对每个子 Host 重拉；被判 `tombstoned` 的删除前旧行同样 | §3.5 有墓碑的 Thread 第一次插入时，在同一单元里用 `deleted_threads` 给 `origin_seq_max` 播种（`max_seq = 0, applied = snapshot`，冲突时 `applied` 取较大值）；§4.6 `advance` 的条件改为「Thread 在本机存在」，去掉「且没有墓碑」；两处调用点 `replication.ts` 约 204、216 行都加条件 | N30（重建者与持有墓碑的对端上 `lag()` 都为空） |
| I-A | IMPORTANT | 暂存过期按起源时间 `at`，刚暂存的旧事件几秒后就被删，而协议 4 已经越过它，丢失是永久的 | §3.4 v5 加 `pending_events.staged_at`（本机时间，刷新不改），按它过期；保留期开启时 `staged_at < horizon`，`at < horizon` 只留在准入时的 `orphan_expired`；保留期关闭时的 7 天上限用单独的每日定时器（`Retention.start` 在未设保留期时直接返回，`services/retention.ts` 46–47）；删除后 `pending.invalidate()`；§3.6 | N31 |
| I-B | IMPORTANT | 阶段 1 扇出丢了 `meta.from.host` 与 `parentHost`；子 Host 当上 Root 时 `thread_hosts` 缺它作为子 Host 期间的 Thread | §3.3 扇出并集保留这两个内存来源；选 kv `threadHostsComplete`：v5 回填设上，子 Host 模式启动时删掉，Root 模式启动时不在就在 `armLog()` 之前重跑回填 | N35、N36 |
| M1 | MINOR | 换号重建从 `1 × EPOCH` 编号又清空 `log_epochs`，下一个纪元 `n = 1` 撞上重建后的行；没有「将用尽」的处理 | §3.1 从 1 重新编号，`log_epochs` 写一行种子 `n₀ = ⌊N / EPOCH⌋`；启动时 `MAX(n) ≥ 2^21 − 16` 就重建，运行中 `n` 到 2^21 fail-stop | N24 |
| M2 | MINOR | `ensureLogOpen` 的健壮性 | §3.1 五条：快路径也断言不在事务体内；先提交组后重查标志；`synchronous = NORMAL` 放 `finally`；插入辅助函数断言 `nextRowid < base + EPOCH`；在操作的第一个写之前调用（`daemon.ts` 约 4394 行 `ownerDelivery.put` 之前） | N24 |
| M3 | MINOR | `origin_seq` 冲突路径只改存储的 JSON，内存信封与缓存编码（`store.ts` 1345–1348、1364）仍带序号，`publishedJson` 把它推出去 | §3.4 冲突路径 `delete env.originSeq` 并用新编码 `rememberEncoding`；§11 记两个罕见后果（旧版子 Host 为去掉序号的事件另分序号后冲突；`recordRelayProof` 的 `canonicalJson` 不等 → `bad_assignment`，`daemon.ts` 6119–6121） | N29 |
| M4 | MINOR | 迁移：非租约 Store 也要建 v1–v4；回填的本机身份；墓碑集合的读入位置；旧版 CLI 打不开 v5 | §3.6 阶梯分两段（v1–v4 任何进程，v5 起只在 `migrate: true`）；守护进程传本机名字，hostId 在 v5 事务里解析；§3.1、§3.5 墓碑集合在 `armLog()` 时读；README 写明 CLI 要一起升级 | N32 |
| M5 | MINOR | `thread_hosts` 存 hostId，`registry`/`children` 用名字（`daemon.ts` 6082），同一子 Host 可能收到两份 | §3.3 每个键解析成 `Peer`（名字查 `children`，hostId 查新增的 `childByHostId`），按 `Set<Peer>` 去重 | N36 |
| M6 | MINOR | `Peer.enqueueAfterCommit` 在阶段 1 没有调用者，N4 却在阶段 1 的门禁里 | §3.2 标为阶段 2；§5 N4、§9 两个门禁：N4 移到阶段 2 | N4 |

**与评审建议不同或有补充的地方**：

1. **C1：对端快照与重建者不同。** 评审只看了快照相同的情形。对端快照更小时，`(k′, k]` 是一个真实的洞，`lag()` 会报告它；它由拉补的「填不上的洞就越过」分支（`replication.ts` 约 216 行）在一个周期内关掉，这依赖 (b) 的新条件，所以 (c) 两处都要改。对端快照更大只在重建者丢了 WAL 尾时出现，这时重建后区间里的洞看不到，记入 §11，不另加机制。（rev.5：这段分析的前提「对端用自己的快照给远端 origin 播种」本身是 C-1 的错误。远端不再播种以后，两种情形都由拉补了结，§11 的条目删除，见 §16。）
2. **I-A：「保留期开启时，视界规则只留给 `at < horizon`」的读法。** 本文理解为：起源时间与视界的比较只用于准入（`orphan_expired`，暂存之前），不再用于驱逐已暂存的行；已暂存的行一律按 `staged_at` 过期。如果评审的本意是「已暂存、且 `at < horizon` 的行仍按视界删」，那会重新打开 I-A 本身：引导时分页送来的旧事件刚暂存就被删。
3. **I-B：选标志而不是每个 Host 都写。** 两个做法都正确。每个 Host 都写 `thread_hosts`，会让每个子 Host 在每个 `(Thread, 非本机 Host)` 第一次出现时多一次写，这些行在子 Host 上从不被读；标志的稳态代价是零（启动读一次 kv），只在模式切换后的那次启动重跑一次回填。按 #319「性能优先」选标志。
4. **M4：hostId 不由守护进程传入。** 评审建议把名字和 hostId 都传给 `Store`。守护进程今天在构造 `Store` 之后才从库里读本机 hostId（`daemon.ts` 约 594 行），构造时还没有它。v5 这一步在自己的事务里用同一个查询解析，结果相同，守护进程的启动顺序不用改。
5. **M1：余量取 16。** 评审只要求「`MAX(n) ≥ 2^21 − c` 时启动重建」，没有给 `c`。一次运行里除了第一次打开，只有纪元写满（约 50 天一次）才再开纪元，16 个余量够一次连续运行约两年。

## 16. 阶段 1 rev.4 增量评审的处置（rev.5）

结论：1 个 CRITICAL、5 个 MINOR，全部在阶段 1；另有一个现存代码缺陷（§1(i)）。同时并入 Round 101 的 Agent ID 绑定（`b2a259b`，下表 B 行）。

| # | 级别 | 发现 | 关闭它的章节 | 不变量 / 测试 |
| --- | --- | --- | --- | --- |
| C-1 | CRITICAL | rev.4 的播种把本机的墓碑快照写成**远端** origin 的 `applied`。远端重建者从 1 重新编号时（阶段 1 混跑期间没有序号下限的旧版子 Host；各 Host 保留期不同、墓碑过期时间不同；WAL 尾丢失），它的真实位置被遮住：`pullThread` 从 `applied` 开始拉（`replication.ts` 174 行），比对按 `MAX(max_seq, applied)` 算已到达的位置（`daemon.ts` 约 6409–6412 行，`store/replication.ts` 29 行）。推送一丢，事件就丢了 | §3.5 播种加 `AND origin_host IN (本机名字, 本机 hostId)`，只播本机 origin：它是唯一一个与 `nextOriginSeq` 下限出自同一行墓碑快照的 origin。远端 origin 不播种，它的滞后是真实的；§4.6 的「Thread 在本机存在」让拉补了结它（`replication.ts` 204 行的页路径、216 行的洞路径）；§11 删去 `k′ > k` 的条目 | N30（加：旧版子 Host 从 1 重建，推送丢失，Root 最终持有每一行；两端墓碑先后过期各一次） |
| M-1 | MINOR | 换号重建没有重映射 `thread_hosts.since`（它也是 rowid） | §3.1 换号重建第 4 步：`since` 全部置 0。新 `logId` 让每个接收方从 0 引导，`since = 0` 让全部相关行作为条目送出 | N24 |
| M-2 | MINOR | 断开时无条件删 `childByHostId`，会删掉重连后新连接的项 | §3.3 只在 `childByHostId.get(id) === peer` 时删，与 `children` 相同（`daemon.ts` 约 1428 行） | N36 |
| M-3 | MINOR | `replicationHints` 若按解析前的 hostId 字符串记，`sendReplicationHints` 用它查 `children` 查不到（`daemon.ts` 约 6088–6099 行） | §3.3 按 `peer.meta.host`（或按 `Peer`）记 | N36 |
| M-4 | MINOR | 保留期很长时，暂存行要占上限一整个保留期 | §3.4 过期条件改为 `staged_at < now − min(7 d, retention)` | N31 |
| M-5 | MINOR | 墓碑判定在集合命中时总要读 `deleted_threads`，而重建后几乎所有事件都写于删除之后 | §3.5 内存里存 `threadId → deleted_at`，`env.at > deleted_at` 时不读；播种不读（「第一次插入」由 `store.ts` 约 1341 行已算出的 `seq` 判断） | N26、N30 |
| M-6 | MINOR | §4.6 引用的 `advance` 行号不对 | §4.6 改为 `store/replication.ts` 38–42 行 | — |
| 现存缺陷 | 代码 | `pullThread` 的起点 `applied` 每次调用只读一次（`replication.ts` 156、174 行），同一 origin 缺口超过 500 时反复取同一页 | §1(i) 记为现存缺陷，由本轮另一项改动在代码里核实并修复；§9 第 0 步：阶段 1 依赖它 | 那项改动自带的测试，列入阶段 1 门禁 |
| B | 代码改动（Round 101） | Agent ID 绑定签发它的 Host（`b2a259b`：`register()` 只凭本机存的证明恢复，否则签发新 ID 并回 `resumeRefused: "not_issued_here"`） | §12 #5 关闭，阶段 2 不需要 `agent.relocated`；§3.3 `registry` 查找在阶段 1 保留，理由改为「路由之后、指派之前」与 `thread_hosts` 缺行，加计数器 `fanout.registry_only`；§6、§14 M9 标注 | N36 |

**与评审建议不同或有补充的地方**：

1. **C-1：远端不播种的代价。** 被远端以序号下限重建的每个 `(Thread, 远端 origin)`，在每个持有它的 Host 上多一个拉补周期；对端还持有很多删除前旧行时，这个周期要拉不止一页。rev.4 的播种省下的正是这一个周期，代价是可能丢事件。按 #319 的优先级，这一处正确性在性能之前，而且多出的只是重建时的一次性工作，不在提交路径上。这也是 §1(i) 的修复成为阶段 1 前提的原因。
2. **C-1：本机的两个键。** 评审写的是 `origin_host IN (self name, self hostId)`。本机 hostId 在 `Store` 构造之后才解析（§3.6，rev.4 M4），插入辅助函数用的是同一个解析结果；查不到绑定时两个参数都传名字。两个键都播：没用上的那个键的行是 `(0, snapshot)`，`max_seq ≤ applied`，不进 `lag()`，之后只可能收到被墓碑拒绝的删除前旧行。
3. **M-1：置 0 而不是换算。** 换算要为每一行 `thread_hosts` 查新旧 rowid 的对应关系；置 0 在阶段 1 不影响任何读者（扇出不看 `since`），在阶段 2 与回填的行同样语义，而换号重建以后接收方本来就要从 0 全量引导一次。
4. **M-4：读法。** 本文把 `min(7 d, retention)` 理解为保留期开启时也有 7 天上限，保留期短于 7 天时按保留期。保留期关闭时 `retention` 视为无穷大，结果仍是 7 天，执行者仍是单独的每日定时器（rev.4 的结构不变，只改条件）。
5. **B：`registry` 查找为什么还留在阶段 1 的并集里。** 绑定以后，对有指派的目标，`registry` 与 `thread_hosts` 指向同一个 Host，按 `Peer` 去重后不多送。但有两种情形 `thread_hosts` 没有这一行、`registry` 有：
   - (1) 路由之后、指派之前：`order.routed`（`daemon.ts` 约 3622 行）先于各目标的 `order.assigned`（约 4393 行）提交，而 `meta.targets` 在路由时就有了这些目标。
   - (2) 升级前的指派写不出回填行（没有 `event_assignments` 行，或 JSON 里没有 `targetHostId`）。

   去掉它，阶段 1（没有 `prior`）在 (1) 上比今天少送 `order.routed`，只能等拉补，违反 rev.4 定下的「阶段 1 扇出不少于今天」（N36）。它的代价是一次内存查找。阶段 2 仍按 §6 退出：(1) 由 `prior` 覆盖；(2) 由 N21 和迁移测试覆盖。阶段 1 的计数器 `fanout.registry_only` 用来确认只有 (1) 让它增长；如果 (2) 也让它增长，就说明回填有漏洞，要在阶段 2 之前补上。
6. **B：升级前已被接管的旧 ID。** `b2a259b` 之前，一个 ID 可以在别的 Host 上凭证明被接管，接管它的 Host 存了证明，之后会继续恢复它。这不会重新带来 §12 #5 的问题：这个 ID 在原 Host 上的旧指派，今天已经因为 `targetHostId` 与目标当前 Host 不等而失败（约 4389、4440 行），新 Host 不需要那些 Thread 的日志。

## 17. 阶段 1 rev.5 评审的处置（rev.6）

结论：0 个 CRITICAL、2 个 IMPORTANT、5 个 MINOR，全部在阶段 1。阶段 1 按本版实现（§12 #1）。

| # | 级别 | 发现 | 关闭它的章节 | 不变量 / 测试 |
| --- | --- | --- | --- | --- |
| I-1 | IMPORTANT | 「Thread 在本机存在」挡住写库以后，Root 删掉而子 Host 仍开着的 T 永远显示落后：每次 `askAhead` 碰到 T，Root 都反向拉一遍 T 的全部历史（`daemon.ts` 约 6408–6420 行），每行都被判 `tombstoned` | §4.6 内存游标（`replication.ts` 207 行）总是推进，只有 204 行的写库受条件约束；加内存表 `rejectedWhileAbsent`，用作拉取起点和 `behind` 的已到达位置，Thread 建起来或重启时清除；§1(i) | N30 |
| I-2 | IMPORTANT | 每页一次的「Thread 存在」判断会越过同一页里先于创建排序的孤儿（明文、时钟偏差让 D 的回复排在 C 的创建之前；`replication.ts` 179–181、200、204 行）；今天的代码有同样的丢失 | §4.6 按逐条结果，把有孤儿判决的 origin 的 `advanced` 封顶在孤儿之前、不计入 `held`、移出 `done`，下一轮重取 | N30 |
| M-a | MINOR | `fanout.registry_only` 把「路由之后、指派之前」和「已指派却缺 `thread_hosts` 行」混在一起；「一个 ID 只在一个 Host」要等每个 Host 都运行 `b2a259b` 才成立（旧版子 Host 仍能接管 ID，Root 的 `registry/sync` 照收，`daemon.ts` 约 6447–6452 行） | §3.3 新计数器 `fanout.registry_assigned_no_row`；标明前提，阶段 1 保留 `registry` 查找不受影响，阶段 2 由协议 5 保证 | N36 |
| M-b | MINOR | `7c9fe1e` 只合并不够：没有它的对端拉重建后的 Thread 时，对 `k + 1..` 的行一直取第一页 | §9 第 0 步：先发布到每一个 Host，阶段 1 在下一个版本；§12 #1 | §1(i) 修复自带的测试 |
| M-c | MINOR | N30 的「旧版子 Host 从 1 重建」只在 Root 删过 T 时成立；Root 从没删过 T 时，新行与旧行冲突、存 NULL 序号，从不被拉补送出（`store/replication.ts` 51 行），也不进 `lag()` | N30 限定范围；§11 新增条目，说明不是退化（今天插入抛出、事件被丢） | N30 |
| M-d | MINOR | 播种与序号下限分在两处，可能一个做了、另一个没做；在远端事件的第一次插入上播种没有必要 | §3.5 播种挪进 `nextOriginSeq`（及 `importPage` 的同一逻辑），在本机 origin 的 `MAX` 为 0 且有墓碑时与下限一起做，用同一次快照读；远端事件的插入不播种 | N30 |
| M-e | MINOR | 洞路径是 `replication.ts` 218–219 行，不是 216 行；§3.5 的主要情形由 204 行的页路径了结；「Thread 存在」的读是每页一次 | §3.5、§4.6、N30 更正（216 是 `7c9fe1e` 之前的行号；§15、§16 的表保留原样作记录） | — |

**与评审建议不同或有补充的地方**：

1. **I-1：记录的不只是 `rejected`。** 页处理完时 Thread 仍不存在，这一页的结果只能是 `rejected` 或（TLS 上的）`staged`，表按页的 `advanced` 记，两者都算。`staged` 的行已在暂存表里，Thread 建起来时由暂存重放，不需要重拉；表项随之清除也无害。另加 1 万项的上限：丢项只多拉一次。
2. **I-2：`orphan_expired` 一并封顶。** 它与 `orphan` 一样只表示「判决时 Thread 不存在」，同一页里创建把 Thread 建起来以后，重取时它会照常存。另外 201 行的 `held` 也要排除封顶之后的事件，否则拉取结束时 218 行的洞路径按 `held` 仍会越过孤儿。
3. **M-a：怎样判断「已有指派」。** 评审没有给做法。本文只要求判断限于 `registry_only` 命中的路径（本来就少），用 Root 已有的指派记录，常见路径不多发语句；具体数据源留给实现。

## 18. 阶段 1 实现说明（Implementation notes）

阶段 1 按 rev.6 实现，6 个提交对应 §9 的第 1–6 步。下面记录规范含糊或与代码不符时的选择；原则是保持协议 4 的行为正确。

1. **schema v5 分步加入。** v5 这一级在第 1 步建立（`log_epochs`、`logId`），之后各步把自己的表和列加进同一级（第 3 步 `thread_hosts` 与回填、第 4 步 `pending_events.staged_at`、第 5 步 `deleted_threads`），第 6 步补齐 N32 的测试与 README。v5 在本分支内从未发布，所以这不算「改已有的级」。
2. **`Store` 的 `migrate` 默认 `false`。** 守护进程传 `migrate: true` 和本机名字；CLI、connector、Supervisor 与测试的 `stateStore` 显式传 `false`。直接插事件的测试和脚本经 `tests/harness/store.ts` 的 `openStore()`（`migrate: true` + `armLog()` + `ensureLogOpen()`）打开。`armLog()` 在 `migrate: false` 的 Store 上抛 `log_not_open`。
3. **`ensureLogOpen()` 的调用点。** 不在 `recordEvent` 入口调用，而在 `writeRecordedEvent` 里真正插事件的单元之前：`order.replaced` 自己的追加之前、事件的 `store.group(durable)` 之前；另有指派提交处（在私有变体 `ownerDelivery.put` 之前）和 `importJournal` 的每一页之前。这样被 `holds` 消费、被拒、被暂存或 live-only 的事件不开纪元（N22 要求「只发这一条读语句」），从不写事件的运行同样不消耗纪元。表驱动测试按源码核对这些点。
4. **没有本机身份的 Store 给所有 origin 编号。** `nextOriginSeq` 只为本机 origin 调用（§3.4）。守护进程的 Store 知道本机（名字与 hostId）；没有传 `host` 的 Store（测试夹具、脚本）沿用 v16 之前的行为，给任何 origin 编号。旧日志导入（`importPage`）对没有位置的旧行仍按 origin 编号（这是一次性的旧数据迁移），只是起点改用与 `nextOriginSeq` 相同的 `originSeqStart`（含墓碑下限与播种）。
5. **`seen` 与心跳。** N9 的「`seen` 只含 stored 或已持有的事件」之外，live-only 的心跳仍进 `seen`：协议 4 下同一心跳经多条链路回声时，靠它避免重复发布。心跳不写库、不影响位置。
6. **孤儿不再发布。** 今天未知 Thread 的非创建事件虽然不写库，却仍会发布（订阅者、UI）。阶段 1 它是 `rejected(orphan)`（TLS 上 `staged`），不发布；Root 的扇出对未知 Thread 本来也送不到任何子 Host，所以协议 4 的转发不受影响。TLS 上证据检查通过、但 Thread 未知的事件，按 `{ kind: "order", id: env.orderId }` 暂存。
7. **`Stopped` 与 `holds` 只对「收到的」事件。** Host 链路和拉补调用 `applyReceived`（带 `received` 标志）。只有它们在停机时抛 `Stopped`、先做 `holds` 预检、并把提交后的失败只记日志（N34）；本地事件是新 ULID，不付这次读，停机时照旧按跳过处理。拉补里原来的 `holds` 检查随之删除（挪到入口）。
8. **`replication.stalled{peer}` 在阶段 1 是计数。** 协议 4 没有链路位置可以「停住」，可重试的失败只记日志、按对端计数，由拉补稍后带回事件。`/api/health` 的 `replication` 对象给出 `skipped{code}`、`stalled{peer}`、`pendingFull`、`pendingExpired`、`originSeqReused`、`afterCommitFailed` 和扇出的两个计数器。
9. **rowid 冲突与纪元号用尽的 fail-stop** 经新的 `Store.onFatal` 钩子交给守护进程的致命错误处理（与组提交失败相同）。
10. **行表不带 `via`。** 阶段 1 的钩子不组帧，`via` 没有读者，留到阶段 2 与组帧一起加。行表的事件项是 `{ rowid, threadId, originHost, originSeq, json }`，相关性缓存的项单独存放、与行表用同一个截断辅助函数（`dropQueued`）。
11. **墓碑在 `seen` 之后判断。** 删除前已经进过 `seen` 的事件再送来时按 `consumed` 丢掉（同样不写库、不复活），重启后 `seen` 为空，才走 `rejected(tombstoned)`。墓碑按保留期裁剪只发生在保留期扫描里，不发生在手工 `cafe prune` 里（保留期关闭时墓碑永久保留）。
12. **`fanout.registry_assigned_no_row` 的数据源**（§17 M-a 留给实现）：`registry_only` 命中时，读这个 Thread 的 `event_assignments` 关联到的事件，看有没有指派给该 Agent。只在这条少见的路径上发语句。
13. **N30 的多 Host 场景**（旧版子 Host 从 1 重建、墓碑先后过期、同页孤儿、`askAhead` 连碰两次）在 Store + `Replication` 层用夹具验证，守护进程层另有一条「删除后重送全部被拒、不留位置行、`orphan_expired`」的测试；没有用真实的多 Host 守护进程复现每一种过期先后。
14. **页数门禁**的结果与取舍见交付报告：rowid 进入 2^32 区间后，`events` 的表键与每个索引条目变长（§3.1、§12 #2 已预见），按「每提交页数」与「每操作页数」两种口径分别给出。
15. **`thread_hosts_host_since` 移到 schema v6**（实现后的跟进）。阶段 1 没有任何查询读这个索引（扇出按 `thread_id` 走主键），而 480 单录制里它约占全部写入页数的 1.0%（604/62,822 帧）。v5 只建表，v6 在阶段 2 建索引（§3.3、§3.7、§9）。

## 19. 阶段 2 rev.6 评审的处置（rev.7）

结论：1 个 CRITICAL、7 个 IMPORTANT、11 个 MINOR，全部在阶段 2。处置按用户的决定（优先级：性能 > 技术债少 > 算法好 > 好维护 > 代码量少；目标是不需要人介入、不留永久分歧）。保留两个前提：协议 5 是一次性切换（`PROTOCOL_VERSION` 拒绝旧对端，不留长期双路径）；Agent ID 绑定签发它的 Host（不加迁移事件）。本节引用的行号按 round-102 `94f3162` 对码。

| # | 级别 | 发现 | 关闭它的章节 | 不变量 / 测试 |
| --- | --- | --- | --- | --- |
| C1 | CRITICAL | 接收方位置按 `(peerKey, logId)` 存，不记相关性方向；Root 与子 Host 互换角色后，旧方向下越过的行在新方向下永远不送 | §2、§3.7 `log_received(peer, log_id, mode, …)`，`mode ∈ fromRoot \| fromChildTls \| fromChildPlain`；§4.1 接收方算出模式、没有位置就从 0 开始，请求带 `mode`，不符回 `mode_mismatch`；§4.4、§4.8 | N37（`log-role-swap.test.ts`：作为子 Host 运行，以 Root 重启，A 起源的每一行都到达；反方向同样） |
| I1 | IMPORTANT | 空日志没有定义的纪元，`mismatch` 热循环 | §4.4「没有纪元的日志」：空日志不报纪元；`after = 0` 永远相容、从不回 `mismatch`；只有 v5 之前旧行的「没有纪元」位置相容（`after < EPOCH`）；`mismatch` 之后的重请求走 2 s 定时器；§3.7 纪元两列可为 NULL；§4.3 帧总是带纪元 | N23 |
| I2 | IMPORTANT | 裁剪过 Thread 又被指派的 Host 拿不到 `prior`（`INSERT OR IGNORE` 保留旧 `since`，`store/thread-hosts.ts` 106 行） | §4.5「按 Thread 的 `log/prior`」：Thread 不存在时，墓碑时间门控放行的条目或带 `cont` 的创建触发；`upTo` 为上界、同一相关性规则、按 `seq` 分页、≤ 1 MiB；待补项随位置持久化，重复无害；§4.3 条目的 `cont` 标记（行表与扫描都不多发语句）；§3.2 行表带 `seq`、`type`；§4.11 | N38；N26 的重新加入用例改由 N38 验证 |
| I3 | IMPORTANT | `prior` 绕过墓碑，每次引导都部分复活被删的 Thread | §3.5、§4.5：`prior` 块带加入事件的 `joinAt`，`joinAt ≤ deleted_at` 时照常查墓碑，`joinAt > deleted_at`（删除后重新加入）才跳过；`log/prior` 的行跳过（触发它的条目已通过门控） | N26 |
| I4 + M7 | IMPORTANT / MINOR | 阶段 2 里删除后重建的 Thread 永远显示滞后；`origin_seq_max` 的逐插入维护在阶段 2 已不为取数服务 | §3.7 schema v6 删 `origin_seq_max` 与触发器的那一半、`advance`、`lag()`；§4.9 滞后改为按链路（出向：状态、对端确认的 `after`、`catchup` 时按行数的 `behind`；入向：状态、`pos`、`stalled`、待补项）；§3.5 播种只属于阶段 1、快照改读 `events`；§3.3 回填重跑改读 `events`；§4.6 `advance` 段标为阶段 1；§6、N20；预期每次提交少写约一页，以 `gate:pages` 实测为准（§9） | N20、N43 |
| I5 | IMPORTANT | 与对端无关的提交从不移动它的位置，重连要重扫几天的日志 | §4.4 页扫描的行预算（≤ 20,000 行或约 5 ms，≤ 500 个条目），`upTo` 是扫过的最后一个 rowid，0 个条目也推进；§4.3 `live` 时 `sentUpTo` 落后超过 `N_POS = 1000` 个 rowid 就发只带位置的帧（理由：约 100 B/帧，重扫限制在一页预算之内）；§4.7 位置在下一个 `BEGIN` 落盘 | N39 |
| I6 | IMPORTANT | 引导成本 | §4.6 每页一条批量 `holds`；`advance` 已不存在（I4）；§4.4、§4.8 每条链路一页一往返、至多一个在途请求、两页之间让出主线程；**不做**「先送 id」的两阶段协议（一次性成本，且已有节奏，§4.8） | N40 |
| I7 | IMPORTANT | 页的相关性要 `(Thread, 对端)` 的 `since`，缓存没有它 | §3.2 行表的 `add` 项带 `since`（阶段 1 代码没有，`store/thread-hosts.ts` 12、107 行）；§4.3 帧的相关性只看内存；§4.4 页扫描一条语句同时算 `since` 与相关性（评审的形状加 `seq`、`type`、`at` 与只对相关行求值的 `json`），不碰 LRU | N39 |
| M1 | MINOR | TLS 下按名字 origin 的行送过去只会 `bad_identity`；`holds` 在身份校验之后 | §4.2 `fromChildTls` 只送 `origin = 本机 hostId`；§3.4 阶段 2 的顺序 `safeParse` → `stopped` → `seen` → `holds` → 身份校验；§11 记明文转 TLS 的残留 | N42 |
| M2 | MINOR | schema v6 在阶段 2 的第 5 步，后面的步骤却依赖它 | §9 阶段 2 第 1 步 | — |
| M3 | MINOR | 删除清单不全 | §6 补：`fanoutStats`、`hasAssignmentTo`（`store.ts` 1988 行）、健康的 `fanout` 对象、`new Replication(...)`（`daemon.ts` 约 789 行）、`replicationTimer`、`replicationBusy`、`Methods.threadEventsSince/replicationState/replicationHint`、`ordered-replication-v1`（`protocol/src/version.ts` 9 行）、`ReplicationPositions.position()`；要改写的测试：`replication-paging`、`log-tombstone`（N30 用 `Replication`）、`log-relevance` 的 `fanout` 断言、`protocol-auth`（29–35 行是断言加注释，不只是注释；26 行的协议版本也要改）。全部对码确认存在 | §9 改写清单 |
| M4 | MINOR | 阶段 2 的心跳怎样选 Host 链路 | §3.2：只按 `thread_hosts`（`hostsOf`，缓存加未命中读表） | — |
| M5 | MINOR | 页扫描两步、每个相关行多一条语句 | 与 I7 一起：§4.4 一条语句 | N39 |
| M6 | MINOR | 提交钩子在主线程上读 `prior` 没有上限（rev.6 是 1 MiB） | §4.3、§4.5：一次提交合计 64 KiB，逐行累计、超过即停，转 `catchup` | N11 |
| M8 | MINOR | 位置落盘的三个漏洞 | §4.7：dirty 在 `COMMIT` 之后才清；每个 `(peer, mode)` 只留当前 `log_id` 的行（换 `id` 时删旧行）；没有事务可搭时每 16 页或空闲 5 s 写一个单行事务 | N18 |
| M9 | MINOR | N15 引用的 `replication-idle.test.ts` 不存在；`registry_assigned_no_row` 要在阶段 1 的现场确认为 0 | §5 N15 改为 `replication-cursor.test.ts` 154 行的空闲用例 → 新文件 `log-idle.test.ts`；§9 阶段 2 第 0 步：Root 上 `/api/health` 的 `replication.fanout.registryAssignedNoRow = 0`，连续运行 ≥ 7 天、`registryOnly > 0` | N15 |
| M10 | MINOR | 不回送的限制没有写明；丢掉的本机起源行没有办法要回 | §11 在 WAL 尾条目旁写明限制；§4.2 `includeOwnOrigin`（`fromChildTls` 忽略）；§4.4 自动触发：发送方从请求看出对端见过本机已没有的行（旧 `logId`、历史里没有的纪元、超过该纪元最大 rowid 的位置）就武装，所有入向位置置 0、`own_origin = 1`，这一轮带 `includeOwnOrigin` 直到 `done`；§3.7 `own_origin` 列 | N41 |
| M11 | MINOR | 「每页至少一个条目」与新的空页、只带位置的帧矛盾 | §4.3、§4.4：「至少一个条目或一行 `prior`」，例外是 `catchup` 帧、只带位置的帧和因预算停下的页 | N39 |

**与评审建议或用户决定不同、或有补充的地方**：

1. **I7：不再需要 `thread_hosts_host_since` 索引。** 决定只要求页扫描用一条语句算 `since`。由此还能推出：加入事件就是 `rowid = since` 的那一行，扫描本身就找到加入点（`since = rowid`），按 `(host, since)` 的索引在阶段 2 也没有读者。所以 v6 不建它（§3.3、§3.7），省下约 1% 的写入页数（§18 #15 的测量）。这是决定之外的一步，理由是性能优先，且不增加任何机制。
2. **I2：触发条件用发送方的 `cont` 标记，而不是「创建事件重建了本机不存在的 Thread」本身。** 后者对每个全新的 Thread 都成立（每个新 Order 的创建都会「建起本机没有的 Thread」），会让每个新 Thread 多一次往返。接收方分不出「全新」与「被裁剪后重建」：`threadId` 是独立的 ULID（`daemon.ts` 约 3473 行），创建事件里没有「这是 follow-up」的可靠标记。发送方知道：它的本机 `seq > 1` 就说明之前还有历史。`seq` 与 `type` 在行表里和扫描里都现成，不多发语句。
3. **I2：待补项的上限与溢出。** 待补项随位置持久化（`log_received.prior_threads`），所以要有上限（1024）。溢出时不丢项，而是整条链路从 0 重新引导：重新引导一定带回全部历史，正确性不依赖待补表的大小。
4. **M10：触发条件不限于「本机日志为空或换了 `logId`」。** 决定举的是丢库的情形。从备份恢复和 WAL 尾丢失时 `logId` 不变、本机日志也不空，单看本机分不出来；但对端的请求里带着它见过的身份和位置，发送方用已有的 `log_epochs` 和一次 rowid 区间读就能判断（§4.4 的三种情形）。这样三种丢失用一条规则覆盖，不需要额外的 kv 或启动时判断。全新的 Host 不会触发（没有对端见过它的行）。
5. **M10：武装以后从 0 重新引导，而不是只为本机起源的行另开一个游标。** 另开游标要多一份持久状态和一套推进规则；从 0 重新引导复用 §4.8 的路径，已持有的行由批量 `holds` 跳过。代价是罕见事件上的一次全量扫描，按节奏进行。从当前位置开始不够：武装可能发生在恢复之后的某次运行里，那时位置可能已经越过了那些行。
6. **M10：TLS 子 Host 不回声 Root 起源的行。** 决定没有区分链路类型。Root 在 TLS 链路上的身份校验要求事件由链路那一端起源（`daemon.ts` 约 5955–5958 行）；为回声放宽它，会让 TLS 子 Host 能以 Root 的名义写事件，所以 `fromChildTls` 忽略 `includeOwnOrigin`，Root 的这部分丢失记入 §11。
7. **I1：「没有纪元」的位置在 `after > 0` 时也相容。** 决定只说了 `after = 0`。v5 升级以后、发送方第一次写事件之前，接收方可能已经从发送方的旧行（v5 之前的行）推进了位置，而发送方仍然没有纪元。这些旧行在 v5 之后不再增加，所以这样的位置是安全的前缀；发送方另断言 `after < EPOCH`。否则每个刚升级、还没写过事件的发送方都会让对端重新引导一次。
8. **M8：「没有事务可搭」的条件。** 决定写的是「每 N 页或空闲时」。取 16 页（引导时每 16 页至多一次单行提交，按每页至多 20,000 行算，崩溃后至多重扫约 32 万行），以及 dirty 超过 5 s 期间没有任何 `BEGIN`。后者也覆盖只收到只带位置的帧的链路。真正空闲（位置不动）时不写，N15 不变。
9. **I4：墓碑快照改读 `events` 有一处语义差别。** `origin_seq_max.applied` 可能超过本机持有的最高序号（拉补越过的位置），新快照不含这一段。只影响「删除时本机从没持有过、`at ≤ deleted_at`」的事件：它可能通过并让 Thread 短暂复活，由下一次保留期扫描再删（§3.5）。序号下限只读本机 origin，不受影响。
10. **C1：帧不带 `mode`。** 角色在一条连接上不变，进入 `live` 的那一页已经确认了模式，帧再带一次只多字节。

## 20. 阶段 2 rev.7 评审的处置（rev.8）

结论：2 个 CRITICAL、6 个 IMPORTANT、11 个 MINOR，全部在阶段 2。处置按用户的决定（优先级不变；目标是不需要人介入、不留永久分歧）。保留：协议 5 一次性切换；Agent ID 绑定签发它的 Host。本节引用的行号按 round-102 `9029cd2` 对码（`store.ts`、`store/*`、`protocol/src` 自 rev.7 以来没有变；`daemon.ts` 的行号随本轮其他提交移动，按「约」引用）。

| # | 级别 | 发现 | 关闭它的章节 | 不变量 / 测试 |
| --- | --- | --- | --- | --- |
| CRIT-1 | CRITICAL | 提交钩子「只看内存」的相关性在 Thread 被 LRU 淘汰后找不到对端（`thread-hosts.ts` 24、约 147 行；`note()` 先跳过本机键，96–97 行；`insertEventRow` 只交出 origin、指派目标、parentHost，`store.ts` 约 1361–1365 行）；阶段 1 靠扇出在事务里调 `hostsOf`（`daemon.ts` 约 6311 行）掩盖 | §4.3：先看行表 `add` 项，否则调 `hostsOf()`，未命中在 `COMMIT` 之后读一次表并填缓存 | N6（加被淘汰 Thread 的用例） |
| CRIT-2 | CRITICAL | `log/prior` 待补项在 2 s 落盘窗口里崩溃会丢；`mismatch` 丢掉它、重新引导时被墓碑拒；超过 1024 项的溢出重引导会无限循环 | §4.5 整段改写为「位置永不越过孤儿」：停在第一个孤儿之前，对至多 8 个孤儿 Thread 发 `log/prior` 取历史，应用后重请求；没有任何持久的待补状态，崩溃与 `mismatch` 之后同一孤儿再触发；§3.7 删 `prior_threads`；§4.3 删 `cont`；§3.4 孤儿结果 `orphan` | N38 |
| I-1 | IMPORTANT | `origin_host` 为 NULL 的 Round 86 之前的行（`store.ts` 约 913–914 行加列，未回填）永远不送 | §4.4 扫描与 `log/prior` 都用 `COALESCE(origin_host, event_host_id, host)`，与 `store.ts` 约 1690 行一致；不做 v6 回填 | N39 |
| I-2 | IMPORTANT | `log/prior` 与加入点 `prior` 排除接收方自己起源的行：裁剪过的子 Host 永远丢了自己的回复；Root 拿不回自己起源的创建；TLS 把回来的行暂存给永远不来的 Order（`daemon.ts` 约 6032–6034 行），挤满 5000 行的 `pending_events` | §4.5 `log/prior` 忽略不回送规则；`fromChildTls` 不做孤儿修复，孤儿照旧暂存，限制记入 §11 | N38 |
| I-3 | IMPORTANT | 没有墓碑的孤儿（墓碑过期、v5 之前删除）不触发，位置越过，工作丢失 | §4.5：任何孤儿都让位置停住；只有墓碑门控不放行（`tombstoned`）与早于视界（`orphan_expired`）的行不是孤儿 | N38 |
| I-4 | IMPORTANT | 重置与在途响应赛跑；不在线对端的内存位置在下次搭车写时盖掉重置 | §4.4 代号 `gen`：响应的 `gen` 与 `after`（或 `threadId`、`cursor`）都相符才应用；重置同时改内存记录并递增 `gen`；§4.7 启动时读入全部 `log_received`，写的是内存记录；武装幂等 | N44 |
| I-5 | IMPORTANT | `type`、`origin_host`、`origin_seq` 在 `json` 之后（`store.ts` 约 791、795、913–914 行），溢出链照样读；每行约 4 次探测；5 ms 只够约 1–2.5k 行，20k 上限碰不到；N39 依赖机器速度；`N_POS` 与 16 页的论证不成立 | §4.4：相关性只看 `since`，删 `EXISTS`；`since` 按页、按 Thread 在 JS 里缓存；预算只按时间（`PAGE_SCAN_MS`），时钟可注入；溢出链代价如实记下、不重排列，交 `gate:pages` 与 `perf-p99` 量；§4.3、§4.7 把 `N_POS = 1000` 与 16 页改为待测初值，交付报告写明实测 R 与选定值（§9） | N39 |
| I-6 | IMPORTANT | 情形 3 误报：`prior` 截断的 `upTo = since − 1` 可能落进前一个纪元；删除纪元末行让最大 rowid 下降；两者都让发送方重新引导所有入向链路 | §4.5 截断时 `upTo` 取 `since` 之前最后一个真实扫过的 rowid；§3.7、§4.4 `log_epochs.hi` 记每个纪元发出过的最高 rowid（开下一纪元时补写、干净停机与换纪元时写、删除时取较大值），情形 3 与它比 | N41、N45 |
| M-1 | MINOR | 钩子先把 `add` 并入缓存再组帧，`rowid < since` 的行既是条目又是 `prior`，破坏 N5 | §3.2、§4.3：组帧先查行表 `add` 项，再看缓存 | N5 |
| M-2 | MINOR | `joinAt` 需要行表里有 `at` | §3.2 行表事件项加 `at` | N26 |
| M-3 | MINOR | 可变长度 `IN (…)` 冲掉 512 条的语句缓存（`store/core.ts` 32–47 行）；批量命中的 id 冲刷 `seen`（`daemon.ts` 约 5685–5687 行） | §4.6 `IN` 长度只取 500/64/8/1（或 `json_each`）；批量命中的 id 不进 `seen` | N40 |
| M-4 | MINOR | `EXISTS` 与 `MIN(since)` 重复 | 与 I-5 一起删 `EXISTS` | N39 |
| M-5 | MINOR | `behind` 在主线程上数至多 10 万行、数的是全部行、看不到不在线的对端 | §4.9 `behind` 改为 rowid 差的估计（跨纪元用 `hi`）；入向列出 `log_received` 的每个记录，含不在线的 | N20 |
| M-6 | MINOR | 改写清单漏了测试与脚本 | §6、§9 补 `metrics`（`/api/metrics` 的 `replicationLag`，路由在 `server.ts` 约 564–570 行）、`event-totals`、`without-rowid`、`schema-ladder`、`schema-v5`、`scripts/stress-hosts.mjs` 的 `NAMED`/`PATTERN`/`TOUCHES`（35–40 行），都已对码 | §9 |
| M-7 | MINOR | 情形 1 在换号重建时也触发；武装 `fromChildTls` 没用；恢复中再武装从 0 重来 | §3.1、§3.7 kv `retiredLogIds`，情形 1 排除它；§4.4 武装 `WHERE own_origin = 0 AND mode <> 'fromChildTls'`，幂等 | N41 |
| M-8 | MINOR | 历史在更新的行之后应用，本机 `seq` 顺序颠倒 | §4.5：应用到第一个孤儿为止，页里其后的行一律不应用，历史先于它们写入，明文写明 | N38 |
| M-9 | MINOR | 删除之后的一条新行（哪怕只是时钟偏差放进来的）就取回整个历史 | §11 如实记下：时钟快于「写到删」的间隔时，被删 Thread 整个复活，由保留期扫描或再次手工删除处理 | — |
| M-10 | MINOR | 阶段 1 里重建的 Thread 补不上；只经直连送出的行恢复不了 | §11 两条都记下（含 follow-up 创建重建 Thread 时不取回本机删过的旧 Order） | — |
| M-11 | MINOR | `mode_mismatch` 应当关闭链路 | §4.1、§4.4、§4.9：收到即关闭链路，不重试 | N37 |

**补充与取舍**：

1. **孤儿之后的行一律不应用**（CRIT-2、M-8）。决定写的是「照常应用非孤儿的行，位置停在第一个孤儿之下」。本文取更严格的读法：页里第一个孤儿之后的行，包括别的 Thread 的行，都留到重请求时再来。这样不必为「孤儿之后、别的 Thread 的行已应用而位置没越过它们」另立规则，重请求时它们由批量 `holds` 跳过；代价至多是一页的重传。同一页里其余的孤儿 Thread 仍然一起收集、一起修复（每页至多 8 个）。
2. **follow-up 的创建不是孤儿**（CRIT-2 去掉 `cont` 的后果）。删掉 `cont` 以后，一个 follow-up 的 `order.created` 落在本机裁剪过的 Thread 上，会直接重建 Thread，而不取回更早的 Order。新的工作完整送达；缺的是本机自己删掉的旧历史。记入 §11（M-10 条目）。决定明确要求去掉 `cont` 与墓碑触发，所以本文不为这一情形另加触发。
3. **真正的孤儿只在本轮内记住**。`unresolved` 集合只在内存里、只活到位置越过它；崩溃只会让它多试一次，所以不需要持久状态，也不会循环。
4. **`log_epochs.hi` 的写入点**。决定写的是「纪元关闭时或删除最大行时」。本文给出三处：开下一纪元的 FULL 事务里补写上一纪元（覆盖崩溃，没有「关闭」可言）；干净停机与换纪元；`deleteThreads` 时对当前纪元取 `MAX(hi, nextRowid − 1)`（比「只在删到最大行时」简单，结果相同，删除本来就罕见）。当前打开的纪元直接用内存里的 `nextRowid − 1`。
5. **批量 `holds` 的块长**。按决定取 500/64/8/1；`json_each` 作为等价的备选，留给实现按 `perf-p99` 选，二者只能留一个。

## 21. 阶段 2 rev.8 复审的处置（rev.9）

结论：2 个 CRITICAL、1 个 IMPORTANT、6 个 MINOR，全部在阶段 2。行号按 round-102 `da3f343` 对码。

| # | 级别 | 发现 | 关闭它的章节 | 不变量 / 测试 |
| --- | --- | --- | --- | --- |
| CRIT-A | CRITICAL | TLS 链路上子 Host 从 Root 收 Agent 事件时，证据检查先于孤儿分支：Thread 不存在时 `missingAssignmentEvidence`（`daemon.ts` 约 5983–5990 行）返回 `{ kind: "order" }`（约 5833 行）而暂存；没有证据的报告抛 `bad_identity`（约 5828 行）；位置越过，修复不发生 | §4.5：`fromRoot`、`fromChildPlain` 上孤儿判断（Thread 不存在或带修复标记，墓碑与 `orphan_expired` 之后）挪到 `noteHostSeen` 与证据检查之前，返回 `orphan`；写明完整顺序；`fromChildTls` 不变 | N38（加 TLS 从 Root 收的用例） |
| CRIT-B | CRITICAL | 修复在历史的创建提交之后、其余历史应用之前停下，Thread 已存在，被保持的孤儿行照常应用，中间的历史永远不取 | §3.7 v6 新表 `thread_repairs(thread_id PRIMARY KEY, peer, mode, started_at) WITHOUT ROWID`；§4.5 第一块同单元写入、最后一块同单元删除；带标记的 Thread 的行按孤儿处理；对端没有更多历史时删除并计数；`deleteThreads` 删除；重置时标记改挂、不清除（`mismatch`/换 `logId` 不动，角色互换改 `mode`，换对端由新链路接手），修复经 `log/prior` 完成；重连主动续修；上限 1024 | N46 |
| IMP-1 | IMPORTANT | `fromRoot` 扫描把每一行的 `json` 都拷进 JS | §4.4：`fromRoot` 只取元数据，相关 rowid 的 `json` 用 500/64/8/1 的固定长度 `IN` 再取；子 Host 两种模式保留 `CASE … THEN json END` | N39 |
| m1 | MINOR | `unresolved` 只活一轮 | §4.5：挂在连接上、按发送方 `logId` 分开，整条连接期间有效 | N38 |
| m2 | MINOR | 修复没有字节预算；链路卡在修复上看不见 | §4.5 每轮 `REPAIR_ROUND_BYTES = 4 MiB`、`cursor` 记在连接内存里分轮续取；§4.9 `repairing: { threads, sinceMs }`，超过 60 s 计入 `stalled` | N46 |
| m3 | MINOR | §11 (b) 没说重建后旧 Order 上的后续事件 | §11：TLS 上暂存、至多 7 天后过期并计数 | — |
| m4 | MINOR | §11 仍写着情形 3 的误报 | §11 改为 rev.8 起已消除 | — |
| m5 | MINOR | 已关闭纪元的 `hi` 为 NULL 要退回扫描 | §3.7 v6 迁移一次 `GROUP BY rowid / EPOCH` 填好 | N45 |
| m6 | MINOR | 加入点 `prior` 的查询没写 `COALESCE` | §4.5 写明查询 | — |
| 快检 CRIT | CRITICAL | 重连续修用 `before = pos + 1`；重置后记录 `pos = 0`，`before = 1` 得到空 `done`、标记被删，旧行又被墓碑拒，Thread 永远残缺 | §4.5：只在记录自标记写入后未被重置（同 `gen`、同 `log_id`、`pos > 0`）时主动续修，否则等下一行触发、`before` 取那一行；`done` 只在 `before > 1` 或发送方带 `none: true` 时删标记 | N46 |
| 快检 m-a | MINOR | 标记按 `thread_id` 一个键，多条链路互相覆盖 | §3.7 键改为 `(thread_id, peer, mode)`；任何标记都让行成为孤儿；每次修复只删自己的；本连接修完后不再因别的标记停住 | N46 |
| 快检 m-b | MINOR | 再也不回来的对端的标记会一直占上限 | §4.5 按 `started_at` 与暂存行同一视界（`now − min(7 d, retention)`）过期，计数 `replication.repair_expired` | N46 |

**补充**：

1. **CRIT-B：重置时标记改挂而不是清除**（决定原为「清除」，后改为采纳本条）。清除会留下一个缺口：从 0 的引导不回送接收方自己起源的行，本机起源、又被本机裁剪的那部分补不回来。改挂以后修复仍经 `log/prior` 完成，它不受不回送规则限制，缺口关闭。
2. **CRIT-B：重连时主动续修。** 决定只说「行再来时会再触发」。崩溃留下的标记，若这个 Thread 之后再没有新行，就会一直留着、占上限。所以链路建立后对同一 `(peer, mode)` 的标记主动发一次 `log/prior`，不必等新行。
3. **CRIT-B：上限到达时的行为。** 选「不开始新修复、孤儿继续停住、健康信号一直亮」，不选「丢掉最旧的标记」：丢标记就重新打开 CRIT-B。正常情况下标记数至多「入向链路数 × 8」，上限只是断言。

**rev.9 终审（e36e963）：0 CRITICAL，可实现。** 两个 MINOR 作为实现要求并入：
- 发送方（含子 Host，`fromChildPlain`）对 `log/prior` 的空结果一律带 `none: true`；`none` 不只由 Root 的 `thread_hosts` 推出。否则 `before = 1` 的孤儿会在每页重问。
- 任一链路对同一 Thread 报 `done` 时，删除该 Thread 的全部标记（不只本链路的），避免子 Host 换 Root 后每个新连接重复修复到过期。
