# Cafe 架构演进总纲 v6（Round 88）

日期：2026-12-07。状态：设计稿（待独立评审）。
前篇：[v5 总纲](2026-12-07-cafe-architecture-master-plan-v5-design.md)（P2.0/P2.1 与 Phase 3 已实现）、[v4 总纲](2026-12-07-cafe-architecture-master-plan-v4-design.md)（Phase 1 单一权威已实现）、[handoff §5](../../handoff/handoff.md#5-waiting-on-the-user-start-the-next-session-here)。

## 0. 这份总纲要解决什么

前五轮把"一条事实多个存储所有者"解决了。**没有解决的是"一个运行进程一个 9 千行对象"**。

本轮实测（git 跟踪，2026-12-07 工作树）：

| 指标 | 当前 | 说明 |
| --- | ---: | --- |
| 产品 TS/TSX | 46,583 | daemon 20,288 / cli 8,647 / web 7,862 / protocol 3,003 / pi 2,144 / connector 1,506 / scripts 2,882 |
| 测试 | 37,214 行 / 293 文件 / 1,721 用例 | 产品代码的 80% |
| `daemon.ts` | **8,959 行 / 350 方法 / 124 字段** | 单文件占 daemon 包 44% |
| `domain/` 全部规则 | **728 行** | 占产品 1.6% |
| 进程内 daemon 启动（测试） | **679 次** | 子进程 46 次 |

结论一句话：**规则已经收拢了，但装规则的容器没有。** `Daemon` 同时是组合根、连接表、名册协调器、Order 编排队列、事件管线、直连传输、Root/子握手、附件代理、健康视图和镜像判定器。这带来四个具体代价：

1. **改动半径大**：任何一处业务改动都要在 9 千行里找位置；现有 banner 不是真实边界（Order 投递计时器在 *Direct links* 段，`updateMeta` 在 *Routing hints* 段，`emitDigests` 在 *Teams* 段）。
2. **同一规则多份**：已核实 `hasOrderRoute` 五种写法、"是不是人"五处、relay 准入四套谓词、launch hash 两份、`OrderFacts` 三个方法产品代码零调用。
3. **减量不可达**：前五轮实测净减 868 + 132 行，因为真正的重复不在存储层，而在 daemon 编排、runtime 适配、客户端语义层。
4. **测试成本高**：不是断言冗余（真冗余 1–2%），而是 679 次进程启动与 341 处 `mkdtempSync`。

## 1. 用户已拍板（2026-12-07，本会话）

1. **路线 B**：先写 v6 总纲，按骨架重排阶段；不采用 A（继续 v5 Phase 序列）或 C（垂直切片重写）。
2. **runtime 适配层合并在范围内**。合并只收"排队 / ack / heartbeat / cancel / shutdown decline"这层公有骨架；各宿主的会话、取消、权限、`markDispatched` 时机保持原位。
3. **本会话目标**：尽量做完计划内的 task；spec 经独立评审后写 plan 并实现；每阶段一笔 commit；全部完成后 local merge 到 `main` 并 push 一次；必须等人的事项记录到 handoff。
4. **纪律不变**：spec → 独立评审（陌生构建者视角）→ plan → TDD → 验证 → 提交；不改协议语义、TLS 信任、授权规则、用户可见行为。

## 2. 目标结构

```
┌─ 入口层（entry）────────────────────────────────────────────┐
│ cli / mcp / web / connector / pi-extension / bridges         │
│ 只做：解析参数、呈现结果、各自的退出码与文案                   │
└───────────────┬─────────────────────────────────────────────┘
                │ @cafe/protocol（wire 类型 + RPC + SSE 分帧）
┌───────────────▼─────────────────────────────────────────────┐
│ transport      server.ts / peer.ts / 连接表 / 双监听 / TLS    │
│                 只做字节、握手、每连接生命周期                 │
├──────────────────────────────────────────────────────────────┤
│ application    Daemon 拆分后的编排：命令、查询、复制、名册协调  │
│                 不持有业务状态机；依赖窄接口                   │
├──────────────────────────────────────────────────────────────┤
│ domain         order-core / thread-state / routing / roster   │
│                 纯函数；只依赖 @cafe/protocol                  │
├──────────────────────────────────────────────────────────────┤
│ store          events 表（唯一读模型）+ 元数据 + 导出器         │
│                 唯一存储门                                     │
└──────────────────────────────────────────────────────────────┘
```

**依赖方向用 lint 守住**（`tests/architecture-boundaries.test.ts` 扩到 `domain/` 与新增 `src/application/`、`src/store/` 目录）。现有规则已作用于 `daemon/src/domain/`，本轮把同一规则推广。

**不新建 npm 包**：#325 仍然留到结构稳定后再评估。目标是在现有工作区内划分目录与窄接口。

## 3. 债务清单（实测，逐条对码）

### 3.1 `daemon.ts` 的真实聚类

按方法归属而非现有 banner 重新聚类（行数为区段跨度，helper 交错所以略超总行数）：

| # | 集群 | 行 | 方法 | 层 |
| --- | --- | ---: | ---: | --- |
| 1 | 组合/装配/启动/TLS/关闭 | ~960 | ~35 | (c)+(b) |
| 2 | 连接、握手、存活 | ~590 | 18 | (c) |
| 3 | Registry 发布 | ~35 | 5 | (b) |
| 4 | Teams/名册复制 + supervisor 控制 | ~1,450 | 65 | (b)，少量 (a) |
| 5 | 身份/显示名/地址 | 485 | 25 | (b)+(c) |
| 6 | Order 命令路径（创建/替换/取消/续单/澄清/路由） | ~1,470 | 52 | (b) |
| 7 | Order 生命周期壳（reducer effects + 计时器） | 260 | 15 | (b) 壳 |
| 8 | 直连 + 补齐 | 231 | 12 | (c) |
| 9 | 事件管线（记录→持久化→投影→fanout） | 648 | 20 | (b)+(c) |
| 10 | 路由提示 | 54 | 5 | (a)/(b) |
| 11 | 事件相邻 Order helper | 151 | 11 | (b) |
| 12 | 重启恢复 | 260 | 6 | (b) 语义 |
| 13 | Root 侧（子准入 + handler） | 246 | 3 | (c)+(b) |
| 14 | 子 uplink / 拨号 / 发现 | 389 | 16 | (c) |
| 15 | retention / search / artifact GC | 370 | 13 | (b)+存储 |
| 16 | introspection / health | ~360 | 6 | (a)/(b) |
| 17 | attachments | 122 | 13 | (c) |
| 18 | 视图 / task projection | ~330 | 20 | (a)/(b) |
| 19 | mirrors（v4-20）+ host-seen | 156 | 13 | (a)/(b) |

### 3.2 已核实的重复（不是估算）

| 规则 | 位置 | 性质 |
| --- | --- | --- |
| relay 准入（verify → owner 校验 → record → deliver） | `daemon.ts:4981`（strict）、`5192`（直连）、`7037`（Root→子）、`7530`（子→Root） | **骨架可合，谓词不可合**（信任边界不同） |
| "这台 Host 是否可路由" | 一个 helper `hasOrderRoute` + wrapper，但**五个调用点的前置 guard 不同**（角色/observer/status/direct-link） | 不是五份实现；是调用点 guard 不一致 |
| "是不是人" | `routeEscalation`/`parentAsker`/`personAskerThread`/`personRecipient`/`ownsHumanOrder`/`reportAsOwner` | 六个**语义不同**的判断（role vs `cli:` 前缀 vs origin vs label 集合），不能直接合 |
| launch hash | `supervisor.ts:1022` vs `protocol/src/cafeFile.ts:218` | 两份，键集不同 |
| `OrderFacts.replacementOf/resultMarkers/close` | 产品代码零调用，但被 `scripts/capture-journal-answers.ts` 录制进冻结答案表 | 不能单独删；要与 capture 条目一起 retire |
| 每 Thread 删除清理 | `deleteThread` vs `prune` | 五步大体相同，但**顺序不同**且 prune 多一步 `deleteAgentEventsBefore` |
| `teamRoster` 转发 | Root 与 child 两份（`notifyAgent` vs 本地 `agents.get`） | 仅 teamRoster 逐字相同；`channelDigest` 的 child 版本是**本地投递**，合并会改路由 |
| 标记 Host 的 agent 离线 | `onPeerClosed` vs `setRootOnline` | 两个**过滤条件不同**的投影（后者跳过已建直连的 Host） |
| runtime 队列机 | `serve.ts:117-205`、`barista.ts:62-135`、`session-host.ts:110-230`、`pi-extension:459-1018` | **存储/ack/cancel/drain 骨架可合；调度策略不同**（见 §4 P5） |
| 测试双臂对照 | `tests/store-events-read.test.ts:49`（`fileArm === sqliteArm`） | 自己比自己 |
| 测试纯转发复测 | `tests/order-facts.test.ts:157-187` | Store 行为重复 |

### 3.3 死代码与陈旧配置

- `vitest.config.ts` 的 `PROCESS_TESTS` 仍列 `k1b-strict-witness`（文件已删）。
- `order-facts.ts` 三个产品零调用的方法（上面已列）。

## 4. 阶段划分

每段独立可发布可回滚，每段一笔 commit，每段全量测试绿。顺序按"风险低、收益确定"优先，**不按行数优先**。

### P0 · 冻结基线与门禁（Round 88 已实现）

**交付**
- `scripts/perf-matrix.ts`（新）：固定负载矩阵跑四段计时（提交 / 收件 / runtime / 订阅可见）。负载：单机与三 Host；Thread 1k / 10k / 100k 事件；冷热盘；`synchronous=NORMAL`。
- 确定性门禁（不是计时断言）：
  - 稳态 append 的 `journalIoStats` 字节与哈希调用为 0（已有 `append-io-cost.test.ts`）。
  - 精确 Order 读的 `readBytes` 为常数（已有）。
  - 启动 scan 次数计数（新增）。
- 记录一份 baseline 报告到 `docs/superpowers/plans/2026-12-07-round-88-baseline.md`。

**门禁**：脚本在本机可复现；报告标注哪些数字是实测、哪些是目标。

**明确不做**：不把计时写成 CI 断言（机器差异会造成假红）。

### P1 · daemon 机械抽取（不改语义）

**Round 88 已实现**：`src/net/addresses.ts`、`src/artifacts.ts`、`src/mirrors.ts`（三块均为搬移，计 0）。`health.ts` 与 `orders/shell.ts` 按评审意见推迟，理由见 §9。

从 `daemon.ts` 抽出，方法体基本原样，仅改可见性与传参：

| 目标 | 内容 | 预估 |
| --- | --- | ---: |
| `src/net/addresses.ts` | `joinCommandsFor`/`joinAddresses`/`lanAddress`/`hostWithPort`/`bareHost`/`advertisedAddress`/`assertDaemonAddress`/`hasPort` | −82 |
| `src/artifacts.ts` | 附件段 + pull 队列 + staged/orphan GC | −244 |
| `src/mirrors.ts` | v4-20 段（host-seen、ownerState、mirrorOf、abandon*） | −156 |
| `src/health.ts` | `metrics`/`runtimeConfig`/`doctor`/`tlsCheck`（只读；依赖用回调注入） | −290 |
| `src/orders/shell.ts` | Order 生命周期壳（effects 执行 + ack/grace/deadline 计时器） | −260 |

**门禁**：typecheck 干净；全量绿；每段删除的方法必须在 diff 里可见地从 `daemon.ts` 消失（不允许留转发包装）。`Daemon` 只保留装配调用。

**评审修正：health 与 order shell 不是机械搬移。**
- `doctor()` 会写状态：`daemons()` 改写记录并清理过期 refusal、`openCopies()`→`mirrorOf()` 可能 dropMarks（持久化 kv）。抽取必须把这三个副作用显式注入，不能当成只读视图。
- `orders/shell.ts` 拥有 `Tracking` 上的计时器（`t.timers`/`t.deadline`/`t.grace`），只在 `stop()` 里清理、由 `recover()` 重建，并读 `activeTracking`。它**不是**可以直接搬走的纯壳：搬运前必须先补 stop()/recover() 的计时器泄漏断言。**本轮若证据不足，P1 只做 addresses/artifacts/mirrors 三块。**

**保留在原地的**：连接与握手（`1262-1850`）、子 uplink（`7206-7594`）——传输适配与授权语义长在一起，拆开必然改行为。

### P2 · 复制收口（P2.2 三个缺口 + P2.3 事务）

沿用 [P2.2 计划](2026-12-07-p22-cursor-replication.md)，补三个必做缺口：

1. **新 origin 发现**：`threadEventsSince` 响应带 `origins: {host, maxSeq}[]`。
2. **在线实时触发**：两处即时报告补齐（现 `daemon.ts` 约 1660/7669 的 `uplink.request(threadBackfill,{events:[report]})`）改走复制推送路径，不再走时间窗补齐。
3. **child→Root 方向**：子 Host 重连时先发摘要，Root 按 origin 拉。

P2.3：`stagePendingEvent` 已包 `BEGIN IMMEDIATE`（Round 86 已做，核实）；`pending_events` 触发改游标。

**门禁**：三链路（Root→子、子→Root、离线直连）× 明文/TLS；断线→写入→重连后源端与目标端 `(origin_host, origin_seq)` **集合相等，且跨过的正数事件数 > 0**；丢 ACK 负对照。**评审修正：`replicationLag()==0` 是必要条件不是充分条件——空历史也返回 0。**`ordered-replication-v1` 只在三个缺口都实装后移回 `CURRENT_FEATURES`。

**风险**：旧 peer 混合网络。capability 门控，旧路径只降级为 push。

### P3 · teams 拆分

分三块，按依赖顺序：

1. **G1 `roster-store`**（机械）：名册持久化 + CAS（`teamHash`/`storeTeam`/`persistTeams`/`saveTeams`/CAS/`releaseTeamPins`/`teamRemoved`/`skipSavedTeam`）。约 −400。
2. **G2 `roster-view`**（语义）：`liveRosters`/`teams`/`rosterEntries`/`teamContextFor`/`noteChannelConflict`。约 −300。必须先钉住三处 join 的等价（`liveRosters:1870`、`teams:1900`、`rosterEntries:2277`）。
3. **G3 `team-control`**（语义）：supervisor 控制、TUI 接管、去重成员、`removeLocalTeam`。约 −200。

**门禁**：`v4-31-running-roster`、`team-sync-recovery`、`team-security`、`team-roster-worktree`、`team-path-auth` 全绿且**断言不改**（作为控制臂）。G2/G3 若无法证明等价，停在 G1。

### P4 · routing 抽取 + relay 骨架合一

1. `src/orders/routing.ts`：`decide(order, ctx)` 纯函数；ctx 注入 registry/rosters/router/hints。**失败码与 reason 字符串逐字保持**。这一步是**搬移**（计 0 减量），收益是路由规则脱离 Daemon；顺带删掉的重复 helper 才计入 −80~−150。
2. relay 准入骨架：`admitRelay(peer, payload, routeKind)` 只做 verify + record；四套 owner 谓词留在各自 handler。约 −60。
3. **评审修正**：`hasOrderRoute` 已经只有一个实现；要做的是把五个调用点**不一致的前置 guard** 逐个写成具名谓词，每处一个等价性用例。不做"合并成一个"。
4. **评审修正**："是不是人"的六个判断语义不同（role / `cli:` 前缀 / origin / label 集合）。不合并；只把**逐字相同的两份**（若有）合并，并给每处补负对照。

**门禁**：`routing:eval` 67/67；`routing-rules`/`routing-observability`/`escalate`/`team-security` 全绿；四个 relay handler 各有正负用例（`strict-assignment-relay`、`host-assignment-relay`、`direct-links`、`tls-bootstrap`）。

### P5 · 客户端收敛 + runtime shim

1. **`WorkQueue` 共享骨架**（放 `packages/cli/src/queue.ts`，不进 `@cafe/protocol`——那是浏览器可用的纯类型层）：只拥有存储 + `ack` + `cancel(orderId)` + `drain(reason)` + `stopBeat` 生命周期。
   **评审修正：以下策略全部留在调用方，不并入共享骨架**——`serve` 的 `concurrency>1` 与 kill 进程、`barista` 的串行 AbortController、`session-host` 的 injectTimeout/paused/TUI 接管、pi 扩展的 idle gate/4× 看门狗/64 上限/`markDispatched` 在 `message_end` 的时机。合并前必须先补一条 `serve` 多并发用例，否则"串行化 serve"不会被任何门禁抓到。约 −250（只算真正删除的部分）。
2. **pi 扩展内部**：把等价的 queue/ack/beat/cancel 收敛到同一骨架。约 −200。
3. **客户端语义层**：CLI `follow.ts`、MCP `followUntilClosed`、connector 的等待/取消/重试抽一层共享实现，入口只留参数与呈现。授权、等待预算、退出码、Ctrl-C 语义保持原位。约 −400。

**门禁**：`cli-follow`、`cli-follow-timeout`、`mcp`、`connector`、`pi-extension`、`bridge`、`codex-tui`、`e2e` 全绿；真实 runtime 的 `markDispatched` 时机与取消语义不变（现有测试是控制臂）。

**明确不做**：不合并各入口的授权检查；不合并退出码文案；不改 SSE 分帧（已共享）。

### P6 · 启动增量化 + 搜索/列表 + 测试体系

**Round 88 已实现**：channel 增量计数（9.0→0.012 ms @ 20k Thread）、跟进投影扫描只选未完成 Thread、五个 O(history) 点读改为索引点查/分页、SSE 去重改 seq、删两个冗余测试块与陈旧配置项。

1. 启动六趟扫描各自记住进度（`kv` 水位），稳态只付 `CREATE IF NOT EXISTS` 级成本。**但任何"跳过"必须有确定性计数证明，不能凭假设**。
2. `channelStats` / `channelOutcomes` 全表 group-by 改增量计数（只在实测证明它是热点后做）。
3. 测试：
   - 删 `tests/store-events-read.test.ts`（双臂已退化，替代覆盖：`journal-answers` + `order-facts` + `store-order-close`）：−134。
   - 删 `order-facts.test.ts:157-187` 纯转发复测：−35。
   - 夹具收敛：15 份 CLI 包装 → `cli-runner.runCafe`；11 份 `BIN`；31 个本地 scratch home；TLS enrollment 副本；fake-pi stub。约 −350~800，**不改任何断言**。
   - `PROCESS_TESTS` 去掉已删的 `k1b-strict-witness`。
   - 新增 `perf` 计数门禁。

**门禁**：全量绿；每删一项写明替代覆盖；typecheck 干净。

## 5. 验收

### 5.1 性能（只宣称可索引/可增量化的局部热点）

| 场景 | 固定负载 | 门禁 |
| --- | --- | --- |
| 单 Thread append | 10k 事件 / 500 B | 确定性计数：稳态 append 使 `journalIoStats` 字节与哈希调用为 0 |
| 精确 Order 读 | 100k 事件 | `readBytes` 为常数（已验证，保持） |
| 跨 Host 补齐 | 断线 1 小时后重连 | 游标精确，事件集合相等 |
| 启动 | 1 万 Thread / 200 open | 稳态不重扫；计数证明 |
| 列表 | 2 万 Thread | 保持或改善（实测后决定是否改增量） |

**不宣称**：全系统 100×、模型时间、跨 Host RTT、冷盘首读。

### 5.2 账本（口径修正后）

**只有删除与去重才计入减量；文件移动计 0。** 这是路线图自己的规则（`docs/specs/2026-12-04-cafe-architecture-roadmap.md` §"把重构收益落实到工作量与退场证据"），v6 初稿违反了它——评审抓出 P1 实际是 −276（daemon.ts −824、新模块 +548），而不是初稿写的 −1,030。

| 段 | 计入减量的部分 | 移动（计 0） | 净产品行 |
| --- | --- | --- | ---: |
| P0 | 0（修了两个查询计划缺陷，属于行为修正） | 0 | 0 |
| P1 | 0 | addresses 87 + artifacts 280 + mirrors 203 + health ~290 + shell ~260 | 0 |
| P2 | 删 `flushBackfill`/`BACKFILL_SKEW_MS`/`kv["backfillSince"]`/时间窗读 | 新增 `threadEventsSince` + `pullThread` | −200 ~ −300 |
| P3 | G1 去重（CAS 与 notify 两条管线合一） | G2/G3 为拆分 | −300 ~ −500（G2/G3 完成后） |
| P4 | relay 骨架合一、`hasOrderRoute` 重复调用点收敛 | routing.ts 为搬移 | −80 ~ −150 |
| P5 | 三份 queue/pump 骨架合一 + pi 内部去重 + 客户端语义层 | — | −600 ~ −900 |
| P6 | 删两个测试块；`channelStats`/`channelOutcomes` 若改增量则删除全表 group-by | — | −0 ~ −120 |
| **合计** | | | **−1,180 ~ −1,970** |

测试：−170（两个真冗余块）+ 夹具整合 −350 ~ −800（不改断言）= **−520 ~ −970**。

**这不是"删一半"，也不该写成删一半。** 46.6k 产品行里，能证明重复的只有上面这些；其余是五个入口的交互、五套 runtime 适配的真实宿主差异、TLS/授权/名册的边界逻辑。删掉它们等于删功能。初稿写 −3,470~3,720 是把"移动"和"这一轮以后可能删的"算在了一起。

### 5.2.1 实测（Round 88，本机 macOS arm64，Node 24.22.3）

**两个真实缺陷（不是优化，是回归）**

| 缺陷 | 根因 | 修前 | 修后 |
| --- | --- | ---: | ---: |
| append 随历史线性增长 | `MAX(origin_seq)` 没重复 partial index 的谓词，SQLite 全 Thread 扫索引 | 10k 事件 0.81 ms / 50k 事件 4.12 ms | **0.38 / 0.38 ms（平坦）** |
| 精确 Order 关闭读随历史增长 | `readOrderClose` 用 OR 跨两个列，planner 退回 `events_thread_seq` 全 Thread 扫 | 10k 事件 3.13 ms | **0.03 ms** |

Round 86 记录的"append 已平坦（0.29→0.28 ms）"是错的：那次测量没有覆盖 `nextOriginSeq`。v6 的 P0 修正了它，并加了 `tests/query-plans.test.ts` —— 用 `EXPLAIN QUERY PLAN` 断言，不是计时。

**其余固定负载（修后）**：`readEventsPage(50)` 0.10–0.11 ms 且 1k/10k 相同；冷开+首页 0.15 ms；`listThreads(200)` @ 2k Thread 0.29 ms；`channelStats` @ 2k Thread 0.57 ms。

### 5.3 可靠性

沿用 v5 §5.3：提交前 SIGKILL、导出失败、外部追加、同尺寸替换、断尾、中段坏行、丢 ACK、断线重连、进程中断。每个阶段合并前跑 `authority-drill` 与 `sim-hosts.sh`。

## 6. 风险

| 风险 | 处置 |
| --- | --- |
| 机械抽取改变了 callback 时序（尤其 health 的 `daemons()` 会写记录） | health 抽取只注入只读视图，写路径留在 daemon；抽取段逐段全量绿 |
| Order shell 抽出后计时器在 `stop()`/`recover()` 里漏清 | `stop()` 与 `recover()` 的计时器清理有专门用例；`order-core.test.ts` 保持 |
| 游标复制改变多 Host 可见性时序 | 三链路 × 明文/TLS；副本 Thread 的读与授权与源一致 |
| teams G2/G3 语义漂移 | 现有名册测试断言不改，作控制臂；证明不了就停在 G1 |
| routing 抽取改了失败码/文案 | 失败码逐字对照；`routing:eval` 67/67 |
| runtime shim 改了 `markDispatched` 时机 | 现有测试为控制臂；真实 runtime 冒烟**
| 一次改动过大无法二分 | 每个子段一笔 commit，每笔全量绿 |

## 7. 明确不做

- 不改协议语义、TLS 信任、授权规则、关闭选择、用户可见行为与文案。
- 不新建 npm 包。
- 不重写 runtime 适配的真实宿主行为（只收公有骨架）。
- 不承诺全仓减半；不按 LOC 配额删代码。
- 不碰生产 `~/.cafe` 的迁移；发布与生产重启单独确认。

## 8. 待独立评审确认的问题

1. P1 的 `health` 抽取是否值得（依赖面宽、纯读、收益 290 行）？还是先做 artifacts/mirrors/addresses 三块？
2. P3 的 G2/G3 是否应推迟到下一轮（语义风险高、证据要求高）？
3. P5 的 `WorkQueue` 放在 `@cafe/protocol` 还是 `packages/cli`？（protocol 是浏览器可用类型，Node 队列放进去会污染）
4. P6 的启动增量化是否会被"跳过扫描导致健康数据陈旧"反噬？是否应改为"扫描有界 + 进度可见"？
5. P2 与 P1/P5 无依赖，是否应提前（用户历史顺序是存储/复制优先）？

## 9. 独立评审记录（2026-12-07，Round 88）

评审者：独立子代理（`ecc:architect`），「陌生构建者」视角，逐条对码。结论：**方向成立，但初稿有两处承重错误和六处把"相似"说成"相同"**。已全部修正，记录如下。

| 评审发现 | 严重度 | 处理 |
| --- | --- | --- |
| §5.2 账本把文件搬移算成减量：P1 实为 −276（daemon.ts −824、新模块 +548），不是 −1,030 | CRITICAL | 已重写为「移动计 0、只有删除/去重计入」；总量下修到 −1,180~−1,970 |
| 四份 runtime 队列不是"逐行相同"：`serve` 支持 concurrency>1 并 kill 进程，`barista` 串行 + AbortController，`session-host` 有 injectTimeout/paused/TUI 接管，pi 有 idle gate/看门狗/64 上限，`markDispatched` 时机四处不同 | CRITICAL | 共享骨架只收存储/ack/cancel/drain/stopBeat；调度策略、取消机制、idle gate、看门狗、dispatch 时机全部留在调用方。P5 增加「先补 serve 多并发用例」前置 |
| `hasOrderRoute` 不是"五种写法"：只有一个实现 + 五个 guard 不同的调用点 | IMPORTANT | 改写为「调用点 guard 不一致」，收敛目标是具名谓词而非合并 |
| "是不是人"六个判断语义不同（role / `cli:` 前缀 / origin / label 集合），不能合成一个 `isPerson` | IMPORTANT | 撤回合并，只合并逐字相同的两份并补负对照 |
| `channelDigest` 的 Root/child 版本不同（`notifyAgent` vs 本地投递），只有 `teamRoster` 逐字相同 | IMPORTANT | 删除 `channelDigest` 的重复声明 |
| `onPeerClosed` 与 `setRootOnline` 的离线投影过滤条件不同（后者跳过已建直连的 Host） | IMPORTANT | 改写为「两个相似投影」，不合并 |
| health 抽取不是只读：`daemons()` 写记录、`refusals()` 删记录、`mirrorOf()` 可能持久化 dropMarks | IMPORTANT | 明确要求把这三个副作用显式注入；P1 证据不足时不做 health |
| `orders/shell.ts` 拥有 `Tracking` 计时器，只在 `stop()` 清理、`recover()` 重建，并读 `activeTracking` | IMPORTANT | 标为**非机械搬移**；搬运前先补计时器泄漏断言。P1 默认只做三块 |
| `OrderFacts` 三个方法产品零调用，但被冻结答案表使用 | MINOR | 改为「与 capture 条目一起 retire」，不单独删 |
| `deleteThread` 与 `prune` 步骤顺序不同，prune 多一步 | MINOR | 已注明 |
| P2 实时触发点是 `threadBackfill` 请求，不是 `threadEvent` 扇出 | MINOR | 已改写 |
| `replicationLag()==0` 在空历史上也成立 | MINOR | 改为「集合相等 + 跨过事件数 > 0」为完成判据 |
| 行号相对当前树偏高 25–40 行（P1 已落地） | MINOR | 计划阶段以 tag 后提交为准重锚 |
| 遗漏 `main.ts` 3,062 行、`supervisor.ts` 2,024、`server.ts` 1,527 的双 SSE 生命周期、`store.ts` 2,274 的职责混合 | — | 记入 §7「本轮明确不做」与下一轮候选，不在本总纲范围 |

**评审确认无误、不要改动的部分**：relay 准入确实是四个 handler（骨架可合、谓词不可合）；launch hash 确实是两份不同键集；`OrderFacts` 三个方法确实产品零调用；`stagePendingEvent` 确实已包 `BEGIN IMMEDIATE`；`store-events-read.test.ts` 确实是自己比自己（已删，`journal-answers` 覆盖同一批读）；`ordered-replication-v1` 确实已被 `UNIMPLEMENTED_FEATURES` 挡在广播外；测试规模数字（679 次 daemon 启动、341 处 `mkdtempSync`）准确；banner 错位示例真实。

### 9.1 评审没有抓到、本会话自行测到的缺陷

P0 实际跑起来才发现 Round 86 的"append 已平坦"结论是错的：`nextOriginSeq` 的 `MAX(origin_seq)` 没有重复 partial index 的谓词，每次 append 全 Thread 扫索引（10k 事件 0.81 ms，50k 事件 4.12 ms）；`readOrderClose`/`readOrderEvents` 的 OR 跨列同样退回全 Thread 扫（3.13 ms）。两处都已修，并加了 `tests/query-plans.test.ts` 用 `EXPLAIN QUERY PLAN` 守住。修后 10k 事件 append 0.38 ms、close 读 0.03 ms。
