# Cafe 架构演进总纲 v9（Round 92）

日期：2026-12-08。状态：§2 已实现；§4 经独立评审（§9）修订，S1/S2/S3 已实现；S4 按实测重新划分（§4.2），S4a 实为无状态 → 纯函数；S5 按状态逐片拆（S5a roster CAS 服务、S5b 纯解析模块已实现）；S6 按 §4.4 拆出 S6a/S6b 两个服务（已实现，独立评审见 §4.4 末），其余连接表留 Daemon；E1、E2 已实现（E2 经第二次独立评审，§9.1）。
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
| C | `store/hosts.ts`、`store/artifacts.ts`、`store/agents.ts`、`store/threads.ts` 四个领域；调用点改成 `store.hosts.* / store.artifacts.* / store.agents.* / store.threads.*`，**不留转发**；这几个领域在 Store 上不再有任何转发；Store 对它们只保留事务入口（`putThread`、`commitHostEnrollment`、`saveRegistry`、`saveFollowupProjection`、`rebuildChannelStats`、`backfillParticipants`）。Store 里仍有 events/journal 核心、pending events、kv 与跨域的 `deleteThreads`（评审 M6 更正） | `store.ts` 2,857 → 1,891 行（第二批后 1,765） | `architecture-boundaries`（领域不得 import 组合根/daemon）；全量绿 |
| E1 | `proc/worker-env.ts`：`sanitizedEnv(home)`、`workerBaseEnv(...)`、`workerEnv(base, own)` 三个纯函数取代 supervisor 里三处手写 env；行为不变（worker 继承完整开发环境，删除探针开关） | — | `tests/worker-env.test.ts` 钉住键集合与覆盖顺序；`token` 未设置时**不得**漏出用户自己的 `CAFE_TOKEN` |
| C+ | 第二批领域：`store/replication.ts`（复制位置，从不触发 journal 导入）、`store/principals.ts`（调用方凭据主体）；`parseEnvelope` 与行解码移到 `store/core.ts` | `store.ts` → **1,765** 行 | 同上 |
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
4. **await 之后写 Store 必须重查 stopped**：服务拿 `stopped(): boolean` 依赖，规则同 Round 91（S1–S3 都是同步的；唯一的异步链是 `backfillSearchIndex` 的 `setTimeout` 链，评审 M1）。
6. **依赖是调用时求值的闭包**（评审 C1）：`takeDialogCancellations: (ch) => this.supervisor?.takeDialogCancellations?.(ch) ?? []`、`notify: (id, m, p) => this.notifyAgent(id, m, p)`。**禁止** `bind` 与构造时读到的值——`supervisor` 在构造之后才赋值，绑定时捕获会让生产摘要里的对话框取消无声消失。门禁：`tests/headless-dialog-observation.test.ts`。
7. **服务是 Daemon 上的 public `readonly` 字段**（`daemon.digests` / `daemon.hints`），在 `timing`、`log`、`mirrors` 之后创建；`clearBackgroundTimers()` 用 `this.digests?.stop()`（构造中途抛错时服务可能还没创建，评审 I3）。
8. **共享状态不搬**：被多个服务或 `metrics()` 读的计数（`hintMs/hintRows`、`searchMs`）由服务提供只读访问器，`metrics()` 读访问器（评审 I1/I2）。
5. **门禁**：`architecture-boundaries` 新增一条——`packages/daemon/src/services/**` 不得 import `daemon.ts`/`server.ts`；每片搬移后 `daemon.ts` 净减少的行数与新文件行数都记账（**搬移不计减量**，v6 评审口径）；全量绿、零 unhandled。

### 4.2 切分顺序（低耦合先行）

| 片 | 服务 | 搬走的成员（初稿） | 依赖接口（初稿） | 估计 |
| --- | --- | --- | --- | ---: |
| S1 | `services/observer-digest.ts` `ObserverDigests` | `emitDigests`、`digestSince/digestSinceThread/digestWaitingSig/digestSeq/digestTakeoverAt/digestTimer`、构造时的游标加载、`rootLost()`（原 `setRootOnline(false)` 的游标前移，Daemon 仍以 `!this.stopped` 守卫调用，评审 I4）、`digestPreview`/`DIGEST_PREVIEW_CHARS` | （评审 I2 重写）`store`（threads + kv）、`registry`、`role()`（isRoot/rootOnline/host）、`reachable(rec)`（agents/children 合成）、`fullLatestReply`、`takeDialogCancellations`、`notify`、`log` = 8 | ≈260 行 |
| S2 | （评审 I1 拆分）`services/retention.ts` `Retention`：`search`（返回或记录 `lastSearchMs`）、两个 backfill、prune 计时器、backfill 的 `setTimeout` 链（`stop()` 清理）。`deleteThread`/`prune` 的开放 Order 检查、`metas.delete`、`mirrors.dropMarks`、`hints.invalidate()` **留在 Daemon** | — | `store`、`registry`、`config.retention`、`stopped()`、`log` | ≈180 行 |
| S3 | `services/routing-hints.ts` `RoutingHints` | `ownHints`、`routingHints`、`hintsFor`、`pushHints`/`pushTo(peer)`、`invalidate()`、`setRootHints()`、`cost()`、`localHints/localHintsAt/hintsDirty/rootHints/pushedHints/hintMs/hintRows`、hints 计时器。`routingStats` 是无状态查询，**不搬**（评审 I2） | `store.agents`、`role()`（isRoot/rootOnline）、`children()`、`learn()`、`stopped()`、`log`、`intervalMs` = 7 | ≈130 行 |
| S4 | `services/names.ts` `DisplayNames` | Identity 段（显示名、别名、冲突检查、远程改名） | `registry`、`daemonRecords`、`uplink/children`、`store.kv` | ≈485 行 |
| S5 | `teams/team-service.ts` | Teams 段去掉 S1 后的 roster/CAS/成员解析 | 约 15 个依赖——**先写依赖清单，超过 15 个就再拆** | ≈1,000 行 |
| S6 | `peers/`（direct links、uplink、root side） | 耦合最高（Core 40+），留到 S1–S5 之后 | — | — |

**本轮已做 S3、S1、S2**（S2 按评审 I1 拆：`Retention` 只拿搜索/回填/prune 计时器，删除的组合逻辑留 Daemon，并把 `deleteThread`/`prune` 两份已漂移的删除序列收成 `removeThreads()`）。

**S4 需要重新划分（Round 92 实测）**：「Identity」横幅下 485 行、29 个成员，但引用 Daemon 的 33 种外部成员（`config` 35 次、`hostAliases` 15、`children` 12、`registry` 12、`daemonRecords` 9……），并且**写** `hostAliases`/`displayName` 这些被全 Daemon 读的状态。按规则 2（依赖 ≤15，否则再拆）它不是一个服务，而是三块：
- **registry 发布**（`broadcastDelta`、`deltaFor`、`publishableTo`、`unregister`）——被 Connections/Teams/Root side 调用，最适合先拆；
- **主机网络操作**（`testHost`、`reconnectHost`、`setHostAddress`、`forgetHost`、`onHostForgotten`、`peerUrlFor`、`pinnedAddress`、`verifiedAddress`）——与 S6 peers 一起做；
- **命名**（`renameHost/Agent`、别名增删、冲突检查、`cleanName`）——在 `hostAliases/displayName` 归属定下来之后做（它们目前是 Daemon 全局状态）。S4–S6 在下一轮按同一规则推进。

### 4.4 S6 peers：依赖清单与切片（Round 92 第五批，已独立评审，见本节末）

**实测**（`grep -c "this.<field>"`，daemon.ts @7,806 行）：`uplink` 40、`children` 38、`daemonRecords` 34、`peerUrls` 14、`links` 11、`backfill` 10、`rootHost` 10、`uplinkSocket` 9、`refusedPlaintext` 9、`rootFeatures` 7、`threadLinks` 6、`rootAddressesLearned` 5、`rootDialIndex` 5、`reconnectDelay` 5、`lastRootAddr` 4、`forgotten` 4、`linking` 3、`linkSweep` 3、`tlsEndpoints` 3、`reportedUrls` 3。

**结论**：S6 不是一个服务。`uplink`/`children`/`daemonRecords` 被几乎每个段落读（Orders、Teams、Registry、Health、Replication），按规则 2 不搬——它们是组合根的连接表，留在 Daemon，读者通过闭包拿。能按「状态归属」干净切出的是两块：

- **S6a `services/root-addresses.ts`（`daemon.rootAddresses`）**——子 Host 找 Root 的地址簿：拥有 `rootAddressesLearned`（kv `rootAddresses`，≤8，新的在前）、`lastRootAddr`（kv `lastRoot`）、`rootDialIndex`（#104 轮转）与 mDNS 重新发现的退避（`discoveryDelayMs`/`discoveryTries`/`lastRootDiscoveryAt`）。方法：`load()`、`candidates(configured)`、`pick(list)`、`remember(addrs)`、`connected(target): boolean`（是否换了地址，用于日志）、`failed(n): boolean`（是否该重新发现）、`resetRotation()`、`mayDiscover(now): boolean`。依赖：kv 两个函数。**`Daemon.rootCandidates()` 保留为公开委托**——测试（root-failover、team-sessions）对它打桩，`nextRootTarget` 必须经由它取列表。拨号本身（`connectRoot`/`dialRoot`/握手）留 Daemon：它碰 TLS、注册、复制、摘要接管。
- **S6b `services/link-table.ts`（`daemon.linkTable`）**——直连（ADR-0004）的状态：`links`（host → {peer, ws, lastUsed}）、`linking`（在途拨号去重）、`threadLinks`（Thread → 参与的 peer 集合）、`peerUrls`（kv `peerUrls`）与空闲清扫计时器。方法：`get/set/delete` 链接、`pending/track` 在途、`touch(peer)`、`join(threadId, peer)`、`drop(peer)`、`peersOf(threadId)`、`sweep(now, idleMs)`、`urlOf/hasUrl/forgetUrl/learnUrls(list): boolean`、`closeAll()`。依赖：kv、`idleMs()`、`log`。**建链（`link()` 里的 WebSocket、TLS 身份校验、`bindLink` 处理器）留 Daemon**：它要 12 个以上 Daemon 成员（`resolveDaemonUrl`、`linkOptions`、`verifyHostHello`、`trustBinding`、`bindHostCertificate`……），超出规则 2 的上限；`learnPeers` 里的 `rootDaemonsOnline` 部分也留 Daemon（它属于 owner 在线视图，不属于直连）。

**不变式（两片都要用例钉住）**：①`rootCandidates` 去重且顺序为 配置 → 上次可用 → 学到的；`remember` 过滤非 `host:port`、去重、截到 8、无变化不写 kv。②`failed` 每 `max(2, 2n)` 次触发一次重新发现，`connected` 清零轮转并重置退避。③`drop(peer)` 从每个 Thread 集合里删掉该 peer，空集合删键；`sweep` 只关 `lastUsed` 超过 `idleMs` 的链接。④`learnUrls` 只在有变化时写 kv；`forgetUrl` 写 kv。⑤行为逐字不变：这是搬移，不改协议、不改时序。

**顺序**：S6a → S6b，每片一笔 commit，全量绿再下一片。S6 的其余部分（`children`/`uplink`/`daemonRecords`、Root 侧握手、`refusedPlaintext`）不在本轮。

**§4.4 独立评审（2026-12-08，Round 92 第五批）：0 CRITICAL / 6 IMPORTANT / 4 MINOR，全部采纳。**
- I1 链接删除必须是「比较后删除」：`deleteIf(host, peer)`；`touch(peer)` 同样带 `peer ===` 守卫。用例：旧 socket 关闭不得删掉替换它的新链接。
- I2 `onHostForgotten`：`dropHost(host)`（删并关闭链接，无条件）、`forgetUrl(host): string | undefined`（删到了才写 kv）、`urls()`（供 `releasablePins`）。
- I3 补读者：`firstOpen()`（`replicationPeer`）；其余读者走 `get/hasUrl/urlOf/peersOf`。
- I4 动到的测试逐一改到服务上，在 commit 里点名；`rememberRootAddresses` → `daemon.rootAddresses.remember`，`peerUrlFor` 留在 Daemon（被 5 个测试文件当作公开诊断接口，且已有文档说明用途）。
- I5 发现门控顺序：Daemon 先查 `stopped`/`rootOnline`/`config.discovery`/`CAFE_DISCOVERY`，再调 `mayDiscover(now)`；后者依次查次数上限、速率，最后才改计数。
- I6 打桩点：`failed(n)` 的 `n` 由 Daemon 传 `this.rootCandidates().length`；`pick(list, fallback)` 保留空列表回落到 `config.root`。
- M1 日志与 kv 顺序：Daemon 先比较 `last !== target` 并打日志，再调 `connected(target)` 写 kv，顺序不变。M2（握手成功段在 `await` 之后没有再查 `stopped`）是旧问题，记录不在搬移中改。M3 `peerUrls` 载入与清扫计时器只在非 Root 分支；`clearBackgroundTimers` 停计时器；`closeAll()` 留在 `stop()` 的 `finally` 里、`store.close()` 之前。M4 `track(host, promise)` 存并返回带 `.finally` 的同一个 promise。
- 追加不变式：Root 不载入 `peerUrls`、不起清扫；`stop()` 后无链接 socket；`setRoot` 重置轮转；停用/已停/在线时不增加 `discoveryTries`；空候选回落 `config.root`。

### 4.3 风险与处置

| 风险 | 处置 |
| --- | --- |
| 测试经 `this["digestSince"]` 之类访问私有字段 | 搬移时同步改成 `daemon.digests[...]`；改不动的（依赖内部结构的用例）在 commit 里点名 |
| 计时器所有权：`stop()` 必须清掉服务的计时器 | 服务提供 `stop()`；Daemon.stop 调用；`order-shell-timers` 式的用例覆盖「stop 后无计时器」 |
| 服务依赖接口膨胀成「半个 Daemon」 | 规则 2 + 依赖数上限（S1–S3 每个 ≤ 8 个） |
| 搬移改出行为差异 | 纯搬移：方法体原样，只改 `this.x` → `this.deps.x`；同一笔 commit 不做任何「顺手优化」 |

## 5. E 段：supervisor / cli

- **E1 已完成**（见 §2）。已知项留给拍板 b：非 team worker 也会继承 daemon 进程自身环境里的 `CAFE_TEAM_*` 等 `CAFE_*` 变量（评审 M2）。
- **E2 cli 命令组**：`cli/main.ts` 3,173 行、105 个命令。按命令名前缀拆到 `cli/commands/*.ts`，`main.ts` 只留解析与分发。机械但面大，**下一轮**做（需先列出命令 → 文件的映射表并评审）。

### 5.1 E2 映射表（Round 92 第二批；评审后已按 §9.1 的修正映射实现）

`cli/main.ts` 3,173 行：第 1–570 行是共享助手与模块级状态（`base/daemonRequest/api/healthy/ensureDaemon/out/describe/follow/...`、`JSON_OUT`、`remoteRequest`、`lastHealthCode/Error`），第 571–652 行建 `program`（`preAction` 里赋值 `JSON_OUT`），之后是按顺序注册的命令组，第 3088 行起是未知命令提示与 `parse`。

| 目标文件 | 来源行 | 内容 |
| --- | --- | --- |
| `cli/context.ts` | 46–570 | 共享助手；可变状态只在本模块赋值，对外给 `jsonOut()` / `setJsonOut()` 之类的访问器 |
| `cli/commands/update.ts` | 653–724 | `update` |
| `cli/commands/daemon.ts` | 725–1114 | `daemon` |
| `cli/commands/core.ts` | 1115–1683 | `operator` 组 + 顶层的 ask/thread/... 与它们的助手（`printThreads` 等） |
| `cli/commands/names.ts` | 1684–1842 | `host`、`agent` |
| `cli/commands/root.ts` | 1843–1949 | `root` |
| `cli/commands/config.ts` | 1950–2050 | `config`、`router` |
| `cli/commands/barista.ts` | 2051–2198 | `barista` 与 roster 定位助手 |
| `cli/commands/team.ts` | 2199–2766 | `team` |
| `cli/commands/integrations.ts` | 2767–3000 | `mcp`、`claude`、`extension`、`commands` |
| `cli/commands/artifacts.ts` | 3001–3087 | `artifacts` |
| `cli/main.ts` | 571–652 + 3088–3174 | 建 `program`、按原顺序调用各 `register(program)`、未知命令提示、`parse` |

规则与陷阱：
1. **注册顺序不变**（帮助输出按注册顺序列命令）：main.ts 在原位置依次调用 `register*`。
2. **`MAIN` 只能在 main.ts 计算**：`daemon start` 用它重新拉起 CLI；发布版是 esbuild 单文件（`scripts/build-release.mjs` 以 main.ts 为入口），源码版是 main.ts。在 context.ts 里用 `import.meta.url` 计算会在源码运行时指向 context.ts。由 main.ts 注入。
3. **`here`（入口目录）**用于 `../package.json`、`../bin/cafe.js`：context.ts 与 main.ts 同目录、发布版同文件，所以可以在 context.ts 计算；但与 `MAIN` 一起注入更不易出错。
4. 门禁：typecheck；全量（cli 测试是子进程跑真 CLI）；`npm run test:release`（打包后冒烟，覆盖单文件 bundle 的路径）；`cafe --help` 输出与改前逐字相同（新增一条用例）。

## 6. 明确不做 / 必须等人

- **等人**：限定范围 worker token（拍板 b，下个 session 讨论）；E1 只留接缝。
- **等人**：`pending_events` 退役（需三 Host 因果乱序用例）；teams G2/G3。
- **不做**：协议、TLS 信任、授权规则、用户可见文案的任何改变；全仓重写；DI 容器/事件总线。

## 7. 与「减半 / 100×」的关系（诚实口径）

- **性能**：本轮兑现的是「启动不随历史变坏」（4.3 s → 0.94 s @20k）、「扇出不随接收者数变坏」（12×）、写路径单点 3.8×、点读 2–2.5×。不宣称全仓 100×。
- **减量**：领域拆分与服务化是**搬移**，不计减量；真实减量来自删掉的重复（14 处事务模板 → 1，4 份行映射 → 1，4 份 operator 检查 → 1，两个手写语句缓存 → 0，`api()` 的 if 链 → 表）。

## 9. 独立评审记录（2026-12-08，Round 92）

评审者：独立子代理（`ecc:architect`，只读），逐条对码。结论：§4 照原文无法落地——S1–S3 的依赖清单不全，S2 与「不留转发」规则冲突，并有一处会无声删掉生产功能的接线方式。全部采纳。

| # | 严重度 | 发现 | 处置 |
| --- | --- | --- | --- |
| C1 | CRITICAL | `supervisor` 在构造后才赋值；若 S1 在构造时捕获 `takeDialogCancellations`/`notifyAgent`（`bind` 或读值），生产摘要的 `headlessDialogCancellations` 无声消失，测试的 spy 也看不到调用 | §4.1 规则 6：依赖是调用时求值的闭包，禁止 `bind`；`headless-dialog-observation` 为门禁 |
| I1 | IMPORTANT | S2 的 `deleteThread`/`prune` 写 Daemon 的 `metas`、调 `mirrors`、读 `tracking`、置 S3 的 `hintsDirty`；`search` 写 `metrics()` 读的 `searchMs` | S2 拆分：组合逻辑留 Daemon，`Retention` 只拿自己的状态；推迟到下一轮 |
| I2 | IMPORTANT | 三份依赖表不全（S1 还读 `agents/children`、`timing`、`kv`；S3 不读 `registry` 却要 `rootOnline/stopped/learn`、拥有 `rootHints/hintMs/hintRows`） | 表按代码重写，相关读合成一个依赖以守住 ≤8；S3 增加 `invalidate/setRootHints/cost/pushTo`；`routingStats` 不搬 |
| I3 | IMPORTANT | 构造中途抛错时 `clearBackgroundTimers()` 调服务 `stop()` 可能 TypeError 掩盖真错；游标加载早于 `timing` | 规则 7：可选链 `stop()`；服务在 `timing` 之后创建、计时器在原位置启动 |
| I4 | IMPORTANT | `setRootOnline(false)` 的游标前移依赖 `!this.stopped`，否则 ws 关闭回调里写已关闭的库 | Daemon 保留守卫，调用 `digests.rootLost()` |
| I5 | IMPORTANT | E1 已在工作区实现，spec 名称与之不符 | 移入 §2，用真实函数名；已单独提交 |
| I6 | IMPORTANT | `hints-timer-stop` 写 `daemon.hintsDirty/localHintsAt`，搬走后会无声失效；`digestPreview` 被测试 import | 服务为 public readonly 字段；同一 commit 把这些测试改到 `daemon.hints`；`digestPreview` 随 S1 搬，不从 daemon.ts 再导出 |
| M1 | MINOR | `backfillSearchIndex` 的 `setTimeout` 链 `stop()` 不跟踪 | 随 `Retention`（下一轮）处理 |
| M2 | MINOR | `token` 未设置时 `CAFE_TOKEN: undefined` 覆盖继承值，spawn 时丢弃——正确，但无测试钉住；「整洁化」成条件展开会漏出用户 token | 加用例；`CAFE_TEAM_*` 继承记为拍板 b 的已知项 |
| M3 | MINOR | 语句缓存是 FIFO 不是 LRU，变长 `IN` 文本会挤掉热语句 | 命中时 delete+set（LRU） |
| M4 | MINOR | `tx()` 嵌套不用 SAVEPOINT：外层 catch 内层异常后继续，会提交内层部分写入 | 写入 `tx` 注释：tx 体内不许 try/catch 吞异常（逐个核对现有 tx 体，没有） |
| M5 | MINOR | `startupRepairs` 假定不降级运行 | 注释写明：降级后再升级需删除该 kv 键（不支持降级写入） |
| M6 | MINOR | §2 C 的措辞夸大（Store 仍有大量非事务方法） | 已改 |
| M7 | MINOR | 调度器「无响应落 404」只被首个匹配用例间接钉住 | `api-routes` 加 `PUT /api/baristas` → 404 用例 |

**评审确认无误**：行数；`threads` 11 个二级索引；只 SET 变化列的 UPDATE 正确且 `threads` 无触发器；语句缓存在现有用法下安全（无 `iterate`/`setReadBigInts` 等有状态修改，被淘汰的语句对持有者仍有效，录制器仍看到每次调用）；`tx` 之外无裸 `BEGIN`；404 回落不影响流式/异步处理器（都在首个 await 前 `writeHead`）；P1 标记只在无错误时写；`digestSince*` 只在 daemon.ts 内读；没有测试 spy S1–S3 方法的 prototype。

### 9.1 E2 独立评审（2026-12-08，Round 92 第二批）

评审者：独立子代理（`ecc:architect`，只读）。结论：照 §5.1 原映射拆会让每条 `cafe` 命令在注册阶段崩溃。全部采纳，已实现。

| 严重度 | 发现 | 处置 |
| --- | --- | --- |
| CRITICAL | `barista run` 注册在 team 段，却挂在 barista 段创建的对象上；按原范围拆出 team.ts 会 ReferenceError，所有命令崩溃 | 先在 main.ts 内把它移到 barista 段末尾（子命令顺序不变），再拆 |
| CRITICAL | `MAIN` 必须是入口文件：在 context.ts 计算会在源码运行时指向 context.ts，`daemon start` 静默失败；单文件 bundle 测不出 | main.ts 调 `initEntry({ main, here })`，未注入则抛错；验证用源码运行的 `daemon start` |
| IMPORTANT | `similar/editDistance`、`rootLine` 在 main 保留区却被共享助手/多个命令用；`startTeamMembers`、roster 助手、`lstatSafe` 不在使用者旁 | 先就位搬移（快照不变）再拆 |
| IMPORTANT | 原范围的命令归属不准（`init/status`、`protocol-version`、`ask..report`、`session-host`、`serve`、`doctor/skill` 等） | 按修正映射：13 个组 |
| IMPORTANT | 注册顺序除帮助外还影响未知命令建议（`similar` 稳定排序）与 `quiet(program)` | 先建全命令树 `--help` 快照（119 个命令）作为门禁；`register*` 保持同步 |
| IMPORTANT | `JSON_OUT` 一处写、多处读 | `jsonOut()/setJsonOut()` 访问器 |
| MINOR | `commands/` 目录会与现有 `commands.ts` 并列 | 目录名用 `groups/` |
| MINOR | 组文件中的懒加载要保持懒；相对路径要加深一层 | 生成器同时改写静态与动态 import；`tsc --noUnusedLocals` 剔除每个文件的未用导入 |

结果：`cli/main.ts` 3,173 → 124 行；`cafe --version`（源码运行）0.25 → 0.16 s；快照、全量、`test:release`（19 项）、源码运行的 `daemon start` 全过。
