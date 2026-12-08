# Cafe 架构演进总纲 v9（Round 92）

日期：2026-12-08。状态：设计稿（§1–§3 已实现的部分附实测；§4 起是待评审的设计）。
前篇：[v8 总纲](2026-12-08-cafe-architecture-master-plan-v8-design.md)（§9 评审）、[Round 91 账本](../plans/2026-12-08-round-91-execution.md)。

## 0. 用户拍板（2026-12-08，第三轮）

1. 优先级不变：**性能 > 技术债少 > 算法好 > 好维护 > 代码量少**；「减半 / 100×」是方向不是承诺。
2. 本轮按建议顺序做：重启生产 Root → 读与扇出基线 → B1 统一视图 → 扇出优化 → C 领域拆分 → D 路由表 → v9 spec（`daemon.ts` 切分）。
3. worker env：**默认继承用户完整开发环境**（拍板 a）。限定范围 token **暂不改**（拍板 b），下个 session 讨论。
4. spec 过独立 subagent 评审再写 plan 并实现；每阶段一笔 commit；最后 local merge 到 `main` 并 push。

## 1. 第一步的实测：写路径之外还剩什么

`scripts/perf-read.ts`（新）在进程内 Root 上测读路径与扇出。种子数据每行 meta ≈ 10 KB（生产库实测平均 1.6 KB、最大 4.3 KB，见 §3.3），所以数字偏悲观。

| 场景 | 改前 | 发现 |
| --- | ---: | --- |
| 重启（open + recover）@ 20,000 Thread | **4,387 ms**，RSS 755 MiB | 启动修复按 `(created_at, thread_id)` 键集分页，`status IN (...)` 让**每页**对全部匹配行做 temp B-tree 排序，近似 O(N²)；两项一次性修复（`finalReplyAt`/`finalReport`）**每次启动都重跑** |
| `/api/snapshot`（200 行）@ 2,000 | 35.6 ms | 每行做两遍 `summaryMeta`；`currentOrderIds` 为取一个字段在 JS 里把 200 行 meta 再解析一遍（≈15 ms） |
| 1 事件 → 100 个标签页 + 100 个订阅者 | 0.89 ms，200 次编码 / 626 KiB | 每个接收者各 `JSON.stringify` 一次同一个信封 |
| `putThread` 稳态（活动时间更新） | ≈290 µs | 3–5 条语句各自自动提交；upsert 给 6 个索引列全部赋值，SQLite 会改写**所有**引用这些列的索引（`threads` 有 11 个二级索引），不管值变没变 |
| 点读（`getThread`/`lastSeq`） | 7 / 17 µs | `node:sqlite` 每次 `prepare` 都重新编译 SQL（≈4 µs） |

## 2. 本轮已实现（每项一笔 commit，全量绿）

| 段 | 内容 | 实测 | 门禁 |
| --- | --- | ---: | --- |
| P1 | `threads_terminal_created(terminal, created_at, thread_id)`；启动分页走它；两项一次性修复在**无错误**跑完一轮后记 `kv.startupRepairs`，之后不再跑（有错误的那轮不记，下次重试） | 重启 @20k：4.3 s → **0.94 s** | `tests/startup-scan.test.ts`：对分页方法**实际 prepare 的语句**做 `EXPLAIN QUERY PLAN`（命中索引、无 TEMP B-TREE），键集结果与旧过滤条件逐行相等；第二次 `recover()` 不发这两条查询 |
| B1 | `Daemon.threadView(meta, clip)`，档位 `live / list / detail / full` 必填；列表、搜索、snapshot、子 Thread、详情、`full=1` 频道页、WS 推送全部经它；每行只投影一次 | snapshot 46 → 24 ms（同一种子库） | `list` 档幂等（8 类 meta 用例）；snapshot 与 `/api/threads` 同一行逐字段相等；**修复**：`full=1` 页的报告曾被任务投影重新裁剪到 600 字 |
| P3 | `publishedJson(env)` 发布时编码一次；`Peer.notify(method, params, encodedParams)` 发字节相同的帧；SSE 复用同一字符串；断开的 peer 只清自己订阅的 Thread（反向索引） | 100+100 接收者：0.89 → **0.07 ms** | `tests/fanout-encode.test.ts`：25+25 接收者只编码信封 1 次，帧逐字节相同 |
| P4 | 有界语句缓存（挂在共享句柄上，领域模块同享，测试里的语句录制器仍看到每次调用）；`putThread` 一个事务、只 SET 变了的列；`tx(fn)` 是组合根唯一事务原语（可重入），替换 14 处手写 BEGIN/COMMIT/ROLLBACK；`importPage` 的提交后工作移出事务（以前提交后出错会被「无事务可回滚」掩盖）；`appendEvent` 少编码一次 | `putThread` 290 → **77 µs**；`getThread` 7 → 3.6 µs；`lastSeq` 17 → 6.5 µs | `write-path-incremental`：活动时间更新的 UPDATE 语句逐字断言；一次元数据写只有 1 个 BEGIN |
| C | `store/hosts.ts`、`store/artifacts.ts`、`store/agents.ts`、`store/threads.ts` 四个领域；调用点改成 `store.hosts.* / store.artifacts.* / store.agents.* / store.threads.*`，**不留转发**；Store 只保留事务入口（`putThread`、`commitHostEnrollment`、`saveRegistry`、`saveFollowupProjection`、`rebuildChannelStats`、`backfillParticipants`）与跨域的 `deleteThreads` | `store.ts` 2,857 → **1,891** 行 | `architecture-boundaries`（领域不得 import 组合根/daemon）；全量绿 |
| D | `api()` 从 69 个分支的 if 链变成 20 行调度器 + `ROUTES` 表：精确路径走 Map，正则按声明顺序；监督者就绪守卫在调度前；处理器不写响应时仍落到旧的 404；operator 检查收成具名 `requireOperator` | — | `tests/api-routes.test.ts`：期望路由列表**从改前 if 链解析得出**，逐条校验新调度与旧首个匹配相同 |

### 2.1 刻意没做的（附原因）

- **跨 Thread 批量 flush 元数据**：每 Thread 150 ms 节流计时器已有测试依赖其内部结构，而单次写已降到 77 µs，收益不抵改动。
- **列表的「预裁剪 meta 列」**：能把列表读的字节量减 5×，但生产 meta 平均 1.6 KB，当前 200 行列表本就只读 ~320 KB；维护一列派生数据的代价现在不值。规模变大时重新评估（门槛：平均 meta > 6 KB 或列表 p50 > 20 ms）。
- **三遍启动扫描合并为一遍**（`repairInterruptedCancellations` / `recover` / mirrors）：三者有顺序依赖（修复必须在恢复前完成），合并会改变语义；在 open Thread 数正常（个位数）时成本可忽略。

## 3. 诊断：`daemon.ts`（8,568 行、≈340 个成员）

### 3.1 横幅分区 ≠ 职责

按 `// ----` 横幅统计（行数 / 本段定义的成员 / 引用其它段的成员）：

| 段 | 行 | 成员 | 主要跨段引用 |
| --- | ---: | ---: | --- |
| Core（字段、构造、生命周期） | 1,343 | 187 | — |
| Connections | 588 | 17 | Core 40、Direct links 8、Teams 7 |
| Teams | 1,355 | 58 | Core 33，其它段合计 5 |
| Identity（显示名/别名） | 485 | 29 | Core 28，其它段合计 5 |
| Orders（发起侧） | 1,321 | 47 | Core 34、Direct links 11、Teams 9、Hints 7、Events 7 |
| Direct links | 799 | 46 | Core 40、Orders 6 |
| Events | 663 | 38 | Core 24、Hints 7 |
| Routing hints | 207 | 17 | 段里混着取消通知、投递查找、`fanOutToChildren`、`updateMeta` |
| Recovery | 275 | 6 | Events 10 |
| Root side / Child side | 281 / 405 | 3 / 28 | Core 25 / 40 |
| Retention/search | 235 | 7 | Core 15 |
| Introspection | 602 | 36 | Core 53 |

结论：**按横幅搬文件不成立**（「Routing hints」「Teams」里都混有别的职责：Teams 段同时装着频道列表、观察者摘要、roster CAS）。切分必须**按职责 + 按它拥有的状态**来做。

### 3.2 已有的先例（照着做）

`mirrors.ts`、`artifacts.ts`、`orders/shell.ts`、`health.ts`、`teams/roster-store.ts`：一个类拥有自己的状态（Map/计时器），经**显式的窄依赖接口**拿它需要的 Daemon 事实，Daemon 持有实例。这些搬移都没有改行为，且后来的缺陷没有一个出在接缝上。

## 4. 目标：`daemon.ts` 变成组合根（设计，待评审）

### 4.1 规则

1. **一个服务 = 一块职责 + 它独占的状态**。状态（Map、计时器、游标）随服务搬走；Daemon 不再持有它的字段。
2. **依赖是显式的窄接口**（`XxxDeps`），只列服务真正读写的 Daemon 事实（例如 `store`、`registry`、`isRoot()`、`log`）。**不允许**把 `Daemon` 整个传进去，也不允许 `import type { Daemon }`。
3. **不留转发**：外部调用方（`server.ts`、测试）改成 `daemon.digests.x()`；只有承担组合职责的方法（跨两个以上服务）留在 Daemon。
4. **await 之后写 Store 必须重查 stopped**：服务拿 `stopped(): boolean` 依赖，规则同 Round 91。
5. **门禁**：`architecture-boundaries` 新增一条——`packages/daemon/src/services/**` 不得 import `daemon.ts`/`server.ts`；每片搬移后 `daemon.ts` 净减少的行数与新文件行数都记账（**搬移不计减量**，v6 评审口径）；全量绿、零 unhandled。

### 4.2 切分顺序（低耦合先行）

| 片 | 服务 | 搬走的成员（初稿） | 依赖接口（初稿） | 估计 |
| --- | --- | --- | --- | ---: |
| S1 | `services/observer-digest.ts` `ObserverDigests` | `emitDigests`、`digestSince/digestSinceThread/digestWaitingSig/digestSeq/digestTakeoverAt/digestTimer`、`setRootOnline(false)` 时的游标前移 | `store.threads`、`registry`、`isRoot/rootOnline`、`host`、`fullLatestReply`、`supervisor.takeDialogCancellations`、`notify(observer, digest)` | ≈250 行 |
| S2 | `services/retention.ts` `Retention` | `deleteThread`、`prune`、`schedulePrune`、`backfillSearchIndex`、`backfillThreadParticipants`、`search` | `store`、`metas`（读/删）、`artifacts`、`stopped()`、`log` | ≈235 行 |
| S3 | `services/routing-hints.ts` `RoutingHints` | `ownHints`、`routingHints`、`routingStats`、`hintsFor`、`pushHints`、hints 计时器与缓存 | `store.agents`、`registry`、`children`、`isRoot` | ≈120 行 |
| S4 | `services/names.ts` `DisplayNames` | Identity 段（显示名、别名、冲突检查、远程改名） | `registry`、`daemonRecords`、`uplink/children`、`store.kv` | ≈485 行 |
| S5 | `teams/team-service.ts` | Teams 段去掉 S1 后的 roster/CAS/成员解析 | 约 15 个依赖——**先写依赖清单，超过 15 个就再拆** | ≈1,000 行 |
| S6 | `peers/`（direct links、uplink、root side） | 耦合最高（Core 40+），留到 S1–S5 之后 | — | — |

**本轮只做 S1–S3**（低耦合、状态清晰）。S4–S6 在下一轮按同一规则推进。

### 4.3 风险与处置

| 风险 | 处置 |
| --- | --- |
| 测试经 `this["digestSince"]` 之类访问私有字段 | 搬移时同步改成 `daemon.digests[...]`；改不动的（依赖内部结构的用例）在 commit 里点名 |
| 计时器所有权：`stop()` 必须清掉服务的计时器 | 服务提供 `stop()`；Daemon.stop 调用；`order-shell-timers` 式的用例覆盖「stop 后无计时器」 |
| 服务依赖接口膨胀成「半个 Daemon」 | 规则 2 + 依赖数上限（S1–S3 每个 ≤ 8 个） |
| 搬移改出行为差异 | 纯搬移：方法体原样，只改 `this.x` → `this.deps.x`；同一笔 commit 不做任何「顺手优化」 |

## 5. E 段：supervisor / cli

- **E1 worker env 一处构造**（拍板 a：继承完整开发环境）：`supervisor.ts` 现在有 3 处 env 组装（构造器 `this.env`、`startWorker` 合并、`sanitizedEnv` 探针）。收成 `proc/worker-env.ts` 的 `workerEnv(base, extra)` 与 `probeEnv(home)` 两个纯函数，**行为不变**（仍是 `...process.env` + cafe 变量；仍删除 `CAFE_PROBE`/`CAFE_PROBE_OUT`）。这是给拍板 b（限定范围 token）留的唯一接缝。门禁：纯函数单测钉住两份 env 的键集合。
- **E2 cli 命令组**：`cli/main.ts` 3,173 行、105 个命令。按命令名前缀拆到 `cli/commands/*.ts`，`main.ts` 只留解析与分发。机械但面大，**下一轮**做（需先列出命令 → 文件的映射表并评审）。

## 6. 明确不做 / 必须等人

- **等人**：限定范围 worker token（拍板 b，下个 session 讨论）；E1 只留接缝。
- **等人**：`pending_events` 退役（需三 Host 因果乱序用例）；teams G2/G3。
- **不做**：协议、TLS 信任、授权规则、用户可见文案的任何改变；全仓重写；DI 容器/事件总线。

## 7. 与「减半 / 100×」的关系（诚实口径）

- **性能**：本轮兑现的是「启动不随历史变坏」（4.3 s → 0.94 s @20k）、「扇出不随接收者数变坏」（12×）、写路径单点 3.8×、点读 2–2.5×。不宣称全仓 100×。
- **减量**：领域拆分与服务化是**搬移**，不计减量；真实减量来自删掉的重复（14 处事务模板 → 1，4 份行映射 → 1，4 份 operator 检查 → 1，两个手写语句缓存 → 0，`api()` 的 if 链 → 表）。

## 9. 独立评审记录

（待评审后填写。）
