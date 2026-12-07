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
| "这台 Host 是否可路由" | `4375` + 内联 `2071`/`4481`/`5400`/`5561` | 一个谓词五种写法 |
| "是不是人" | `4760`/`4740`/`4591`/`6601`/`7615` | 五份 |
| launch hash | `supervisor.ts:1022` vs `protocol/src/cafeFile.ts:218` | 两份，键集不同 |
| `OrderFacts.replacementOf/resultMarkers/close` | 产品代码零调用（仅测试与录制脚本） | 空接口，Store 已绕过 |
| 每 Thread 删除清理 | `deleteThread:7659` vs `prune:7686` | 同一五步清理 |
| `channelDigest`/`teamRoster` 转发 | `7015-7022` vs `7473-7480` | 逐字相同 |
| 标记 Host 的 agent 离线 | `onPeerClosed:1392` vs `setRootOnline:7568` | 同一投影，不同触发 |
| runtime 队列机 | `serve.ts:117-205`、`barista.ts:62-135`、`session-host.ts:110-230`、`pi-extension:459-1018` | 三份逐行相同 + 一份等价 |
| 测试双臂对照 | `tests/store-events-read.test.ts:49`（`fileArm === sqliteArm`） | 自己比自己 |
| 测试纯转发复测 | `tests/order-facts.test.ts:157-187` | Store 行为重复 |

### 3.3 死代码与陈旧配置

- `vitest.config.ts` 的 `PROCESS_TESTS` 仍列 `k1b-strict-witness`（文件已删）。
- `order-facts.ts` 三个产品零调用的方法（上面已列）。

## 4. 阶段划分

每段独立可发布可回滚，每段一笔 commit，每段全量测试绿。顺序按"风险低、收益确定"优先，**不按行数优先**。

### P0 · 冻结基线与门禁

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

从 `daemon.ts` 抽出，方法体基本原样，仅改可见性与传参：

| 目标 | 内容 | 预估 |
| --- | --- | ---: |
| `src/net/addresses.ts` | `joinCommandsFor`/`joinAddresses`/`lanAddress`/`hostWithPort`/`bareHost`/`advertisedAddress`/`assertDaemonAddress`/`hasPort` | −82 |
| `src/artifacts.ts` | 附件段 + pull 队列 + staged/orphan GC | −244 |
| `src/mirrors.ts` | v4-20 段（host-seen、ownerState、mirrorOf、abandon*） | −156 |
| `src/health.ts` | `metrics`/`runtimeConfig`/`doctor`/`tlsCheck`（只读；依赖用回调注入） | −290 |
| `src/orders/shell.ts` | Order 生命周期壳（effects 执行 + ack/grace/deadline 计时器） | −260 |

**门禁**：typecheck 干净；全量绿；每段删除的 方法必须在 diff 里可见地从 `daemon.ts` 消失（不允许留转发包装）。`Daemon` 只保留装配调用。

**保留在原地的**：连接与握手（`1262-1850`）、子 uplink（`7206-7594`）——传输适配与授权语义长在一起，拆开必然改行为。

### P2 · 复制收口（P2.2 三个缺口 + P2.3 事务）

沿用 [P2.2 计划](2026-12-07-p22-cursor-replication.md)，补三个必做缺口：

1. **新 origin 发现**：`threadEventsSince` 响应带 `origins: {host, maxSeq}[]`。
2. **在线实时触发**：`daemon.ts:1622`、`7694` 两处即时推送改走 `publishRecordedEvent` 的 `threadEvent`。
3. **child→Root 方向**：子 Host 重连时先发摘要，Root 按 origin 拉。

P2.3：`stagePendingEvent` 已包 `BEGIN IMMEDIATE`（Round 86 已做，核实）；`pending_events` 触发改游标。

**门禁**：三链路（Root→子、子→Root、离线直连）× 明文/TLS；断线→写入→重连后源端与目标端 `(origin_host, origin_seq)` 集合相等；`replicationLag()` 归零作为完成判据；丢 ACK 负对照。`ordered-replication-v1` 只在三个缺口都实装后移回 `CURRENT_FEATURES`。

**风险**：旧 peer 混合网络。capability 门控，旧路径只降级为 push。

### P3 · teams 拆分

分三块，按依赖顺序：

1. **G1 `roster-store`**（机械）：名册持久化 + CAS（`teamHash`/`storeTeam`/`persistTeams`/`saveTeams`/CAS/`releaseTeamPins`/`teamRemoved`/`skipSavedTeam`）。约 −400。
2. **G2 `roster-view`**（语义）：`liveRosters`/`teams`/`rosterEntries`/`teamContextFor`/`noteChannelConflict`。约 −300。必须先钉住三处 join 的等价（`liveRosters:1870`、`teams:1900`、`rosterEntries:2277`）。
3. **G3 `team-control`**（语义）：supervisor 控制、TUI 接管、去重成员、`removeLocalTeam`。约 −200。

**门禁**：`v4-31-running-roster`、`team-sync-recovery`、`team-security`、`team-roster-worktree`、`team-path-auth` 全绿且**断言不改**（作为控制臂）。G2/G3 若无法证明等价，停在 G1。

### P4 · routing 抽取 + relay 骨架合一

1. `src/orders/routing.ts`：`decide(order, ctx)` 纯函数；ctx 注入 registry/rosters/router/hints。**失败码与 reason 字符串逐字保持**（`4493`/`4529`/`4592`/`4643-4715`）。约 −430。
2. relay 准入骨架：`admitRelay(peer, payload, routeKind)` 只做 verify + record；四套 owner 谓词留在各自 handler。约 −60。
3. `hasOrderRoute` 五种写法收敛为一个具名谓词（不改行为）。
4. "是不是人"五份收敛为 `isPerson(candidate, ctx)`。

**门禁**：`routing:eval` 67/67；`routing-rules`/`routing-observability`/`escalate`/`team-security` 全绿；四个 relay handler 各有正负用例（`strict-assignment-relay`、`host-assignment-relay`、`direct-links`、`tls-bootstrap`）。

### P5 · 客户端收敛 + runtime shim

1. **`WorkQueue` 共享骨架**（`@cafe/protocol` 或 `packages/cli/src/queue.ts`）：`push` / `shift` / `cancel(orderId)` / `drain(reason)` / `stopBeat` 生命周期。三个适配器改为使用它，执行函数作为参数注入。约 −250。
2. **pi 扩展内部**：把等价的 queue/ack/beat/cancel 收敛到同一骨架。约 −200。
3. **客户端语义层**：CLI `follow.ts`、MCP `followUntilClosed`、connector 的等待/取消/重试抽一层共享实现，入口只留参数与呈现。授权、等待预算、退出码、Ctrl-C 语义保持原位。约 −400。

**门禁**：`cli-follow`、`cli-follow-timeout`、`mcp`、`connector`、`pi-extension`、`bridge`、`codex-tui`、`e2e` 全绿；真实 runtime 的 `markDispatched` 时机与取消语义不变（现有测试是控制臂）。

**明确不做**：不合并各入口的授权检查；不合并退出码文案；不改 SSE 分帧（已共享）。

### P6 · 启动增量化 + 搜索/列表 + 测试体系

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

### 5.2 减量账本（目标，实测写回）

| 段 | 产品净减 | 测试净减 |
| --- | ---: | ---: |
| P1 | −1,030 | 0 |
| P2 | −200~300 | 0 |
| P3 | −900（若 G2/G3 落地） | 0 |
| P4 | −490 | 0 |
| P5 | −850 | 0 |
| P6 | −0~150 | −520~1,000 |
| 合计 | **−3,470~3,720** | −520~1,000 |

即产品约 −7.5%，测试约 −2.7%。**这不是"删一半"**。诚实结论：46.6k 行里，剩下的是五个入口的交互、五套 runtime 适配的真实宿主差异、以及 TLS/授权/名册的边界逻辑。删掉它们等于删功能。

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
