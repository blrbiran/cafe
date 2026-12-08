# Cafe 架构演进总纲 v10（Round 94）

日期：2026-12-08。状态：独立评审完成（§9，3 CRITICAL / 7 IMPORTANT / 若干 MINOR，全部采纳）；§3–§6 以 §9 的修正为准。**Round 94 已实现**：A（A2 未做）、B1–B5、C2/C3/C4/C6/C8 与 `metaOf`、D1；未做项与原因、实测见 [Round 94 账本](../plans/2026-12-08-round-94-execution.md)。
前篇：[v9 总纲](2026-12-08-cafe-architecture-master-plan-v9-design.md)、[Round 93 账本](../plans/2026-12-08-round-93-execution.md)、[分组提交 §7](2026-12-08-group-commit-design.md)。

## 0. 用户拍板（2026-12-08，Round 94）

1. 优先级不变：**性能 > 技术债少 > 算法好 > 好维护 > 代码量少**；「减半 / 100×」是方向不是承诺。
2. **协议断代**：`PROTOCOL_VERSION` 1 → 2；删除 Round 89 之前节点的回填路径、早期 feature 门禁（`teams`/`channels`/`escalate`/`collect`/`team-sessions` 的 `requireFeature`/`featureWarning`）、弃用字段 `replace: boolean`。**磁盘迁移保留**（`ALTER TABLE` 补列、sync state v1→v2）。新近能力（`host-auth-v1`、`caller-auth-v1`）与 `legacyAliases`（活功能）不动。
3. **叶子证书 TOFU pin 删除**：`security.tls.pins`、`cafe host pin`、`/api/tls/pins`、`trust.ts` 的 `checkPeerPin`/`pinnedIdentityCheck`/`defaultSanCheck`、`releasablePins`/`endpointKeys`。文档改为：CA 指纹是信任锚，Host ID + 公钥指纹的注册绑定（`linkOptions`）是逐节点校验。
4. **零引用一次性脚本删除**：`perf-task-fanout(-exact)`、`perf-lists`、`perf-query-recovery`、`storage-transaction-proof`、`observer-acceptance-replay`、`migrate-events` 及只为它服务的 `events-migration.ts`。`authority-drill`（门禁）与 `perf-p99/read/store/matrix` 保留。

## 1. 测绘（Round 94 开始，只读）

### 1.1 性能：`perf-p99`（480 单，3 Host 同进程，50 标签页）测量窗口

- CPU 饱和（idle 3.7%）。往返 p50 173–182 ms，吞吐 59–61 单/秒；snapshot / 列表 p50 270–300 ms（排队，不是查询本身慢）。
- 自身时间：sqlite 原生 `run`+`get`+`all` ≈ 31%，socket `writev` ≈ 17%（每帧一次系统调用），peer 收帧 26%（含其下游）。`commitGroup` 含下游 42%。
- 逐语句计时（窗口内）：

| 语句 | 次数 | 每单 | 合计 |
| --- | ---: | ---: | ---: |
| `COMMIT` | 4,426 | 9.2 | 1,097 ms（248 µs/次） |
| `SELECT MAX(seq) … WHERE thread_id=?`（`lastSeq`） | 37,600 | **78** | 385 ms |
| `SELECT imported_signature FROM journal_export` | 11,384 | 24 | 50 ms |
| `SELECT export_seq FROM journal_export` | 9,920 | 21 | 39 ms |
| `pending_events` 两条读 | 9,600 | 20 | 91 ms |
| `followup_projection_progress` 读+写 | 15,152 | 32 | 73 ms |
| `SELECT json FROM events WHERE event_id=?` | 7,520 | 16 | 15 ms |

结论：没有单个 100× 的点，成本来自**每单重复的工作**：分组只覆盖一个回调（并发单各提交各的），同一事务里反复问同一个问题（`lastSeq` 78 次/单），每帧一次系统调用，以及 daemon 层按事件的 O(N) 小循环（§1.2）。

### 1.2 结构（三份只读测绘，逐条对码）

- `daemon.ts` 7,802 行：横幅与内容错位约 1,500 行（Direct links/Events/Routing hints 段混着复制、取消、元数据）。**Root 侧（`onChildDaemon`）、Child 侧（`bindUplinkHandlers`）、直连（`bindLink`）三份 peer handler 并行实现**（`threadEventsSince`、`orderRelay`×3、`teamUpsert/teamRemove/channelDigest/teamRoster/hostIdentity/registryUpsert` 各两份）；`isRoot ? children : rootOnline ? uplink : linkTable` 三分路由在 6 处手写；`metas.get(id) ?? store.threads.get(id)` 44 处；`rosterOwners` kv 读 19 处；`local.set + publishAgents` 7 处；rename/alias 三件套。
- 按事件热点：`evictCaches` 在缓存全是开着的 Thread 时每事件 O(M log M)；`writeRecordedEvent` 为计数 `JSON.stringify(meta)`；`linkedParent` 不缓存负结果（每事件 SQL）；`publishRecordedEvent` 无订阅者也分配 Set；`emitDaemons` 每个 child 各编码一次；`teamContextFor` 每次注册扫全部 metas。
- `supervisor.ts` 1,781 行：`syncStates()` 每次整文件读+解析+迁移，51 处调用（注册路径每次两次）；三个 retiring Map 各自惰性清理；`personStop`/`holdAfterSafetyStop`/`stopUnsafeTeamWorkers` 各写一遍读-改-写。
- `server.ts`：已是路由表，但 23 处手写字符串校验、4 处手写 operator 头检查（`requireOperator` 已存在）。
- 跨包：回环判断 9+ 处（语义不一致：pi 不认 `::1`）；附件上传 4 份；daemon 地址/token 解析多份——**pi 与 connector 写死 4777，CLI 读 `config.port`（真 bug）**；SSE 消费循环 4 份；别名显示 cli/web 逐行重复；仅测试使用的生产函数 ~10 个（`computeHints` 与 `hintsFromSummary` 函数体相同等）；Web 的 legacy 频道模式（Web 与 daemon 同版本同进程提供，不可能出现）。
- 测试 330 文件 / 4 万行：重复的是脚手架（149 个文件手写 cleanup 栈、131 个文件手写 `mkdtempSync`），`tests/harness/pair.ts` 的 `rootChild` 几乎无人用；TLS 续期 6 文件同一断言；6 个 1–3 用例的 roster 小文件；约 10 个文件读 daemon 私有字段或断言内部调用次数（阻碍重构）。

## 2. 规则（沿用 v9 §4.1，新增三条）

1. 沿用：一个服务 = 一块职责 + 独占状态；窄依赖接口（≤15）；不留转发；依赖是调用时求值的闭包；搬移不计减量。
2. **新增 · 事务内记忆**：只在一个写事务（`BEGIN IMMEDIATE` 持锁期间）内记住 SQL 读结果；事务结束（COMMIT 或 ROLLBACK）清空。理由：持锁期间不会有第二个写者，记忆与库一致；跨事务缓存会与测试里的「第二个 Store 同时写」和 `UNIQUE(thread_id, seq)` 冲突。
3. **新增 · 去重先于抽服务**：先把重复实现收成一份（handler 表、路由函数、访问器），再按状态归属抽服务——依赖面才会自然 ≤15。
4. **新增 · 每阶段记账**：性能用交错 A/B（≥3 对、同负载）+ 计数门禁（每单 SQL 次数、每单 COMMIT 次数、每单写系统调用数），不以单点倍数下结论；减量按「删掉的重复」记，搬移单列。

## 3. 阶段 A：性能（不改语义，branch `round-94a`）

| 段 | 做法 | 门禁 |
| --- | --- | --- |
| A1 事务内记忆 | `Store` 增加事务作用域的记忆：`lastSeq(threadId)`（追加时在记忆上 +1，命中即用）、`exportedSeq`、`journal_export.imported_signature`、`ensureImported` 的 `stat` 签名（同一事务内同一 Thread 只 stat 一次）。COMMIT/ROLLBACK（含 savepoint 回滚：savepoint 回滚时整张记忆清空，保守）清空。事务外照旧直读。 | 新增 `tests/sql-per-order.test.ts`：一次本地往返的 `MAX(seq)` 查询数有上界（按 A1 后实测钉住）；`journal-core` 的「第二个 Store 同时写」「回滚不导出」「savepoint 回滚」全绿 |
| A2 跨回调分组 | 分组的提交点从 `queueMicrotask` 改为 `setImmediate`（事件循环 check 阶段）：同一轮 poll 阶段里收到的多个 socket 消息/HTTP 请求的事件共用一次 COMMIT。闸门、fail-stop、提交后回调语义不变；`close()` 前 `commitGroup()` 照旧。 | `group-commit`（帧发出时第二个连接可读；强制失败 fail-stop 无帧外泄）全绿；新增用例：两个不同回调（两条 socket 消息同一 tick 到达）的事件共用一次 COMMIT；六个多 Host 文件 × 4 路并行 ≥4 轮，与 main 同条件对照 |
| A3 出站合并写 | `releaseOutbox` 期间对每个涉及的底层 `net.Socket` `cork()`，放完后 `uncork()`（同一 socket 的多帧合成一次 `writev`）。`Peer` 增加可选 `cork/uncork` 钩子，由 daemon 创建的 Peer 提供（取 ws 的底层 socket，取不到就无操作）。 | 新增用例：一组 N 帧到同一 peer 的系统调用数（`writev`/`write` 计数）< N；帧顺序逐字节不变 |
| A4 daemon 按事件热点 | `evictCaches` 无可淘汰项时把下次检查阈值提到当前大小×1.25（冷却）；`metaBytes` 用 `putThread` 返回的字节数，不再 `JSON.stringify(meta)`；`publishRecordedEvent` 无订阅者走快路径、不分配 Set；`emitDaemons` 编码一次（同 `broadcastDelta`）；`teamContextFor` 用 `rosterBook` 定位，不调 `teams()`；`metaOf(threadId)` 统一 44 处回退。`linkedParent` 负缓存**不做**（失效点难证，留待测量）。 | 全量；`cache-bounds`；新增 `evictCaches` 冷却用例 |
| A5 `pending_events` 快路径 | Store 维护「本库是否有任何 pending 行」的计数（open 时 `COUNT(*)`，写入/删除时在事务内调整，ROLLBACK 时恢复）；为 0 时两条每事件读直接返回空。 | `causal-reorder`（ADR-0009 门禁）、`pending` 相关全绿 |
| A6 supervisor 状态内存化 | `syncStates()` 改为内存持有、写时落盘（原子写，格式不变）；启动时读一次并迁移。外部改文件不支持（与现状一致：文件只由 daemon 写）。`mutateState(dir, fn)` 统一读-改-写。 | `team-*`、`supervisor*`、`v4-31-running-roster` 全绿 |

A 段验收：交错 A/B `perf-p99`（全量规模）≥3 对，吞吐、往返 p50/p99 方向一致；每单 COMMIT、`MAX(seq)`、写系统调用数记账。

## 4. 阶段 B：删除（按 §0 拍板，branch `round-94b`）

B1 协议 v2：`PROTOCOL_VERSION = 2`；删 `flushBackfillLegacy`、`threadBackfill` handler、非 strict 的 compat relay（**核对后**：只删仅服务旧节点的分支）；CLI/MCP 早期 feature 门禁；`replace: boolean`（测试改发 `replaceOrderId`）。`FEATURES` 中早期能力名保留在广告里（无害）或一并删除——以「对端都是 v2」为前提删除读取侧检查。
B2 leaf pin 删除（§0.3），§4 与 README、SKILL 文档同步。
B3 脚本删除（§0.4）。
B4 仅测试使用的生产函数：`computeHints`（测试改用 `hintsFromSummary`）、`projectFollowupOutcomes`、`resolveMemberPath`、`resetJournalIoStats`、`lastAssistantText`、`visibleWidth`、`dictFor`、`getState`、`entryScriptOf`——逐个确认无生产调用后删除或改测试走公开入口。`apiRouteList/apiRouteFor` 保留（路由回归门禁）。
B5 Web legacy 频道模式与 `channelsOk` 删除。

门禁：全量、typecheck、`routing:eval`、web check+build、`test:release`；`protocol_mismatch` 用例覆盖 v1 对端被拒。

## 5. 阶段 C：去重与结构（branch `round-94c`）

| 段 | 做法 | 预计 |
| --- | --- | --- |
| C1 `hostRoute(host)` | `{kind: "self" \| "child" \| "uplink" \| "link", peer}` + `notifyHost(host, method, params)`；6 处三分路由收成一处 | −60 行 |
| C2 peer handler 表 | `bindHostLink(peer, role)`：一张 `{method → handler}`，role 只提供身份校验与投递目标；Root 侧/Child 侧/直连共用 `threadEventsSince`、`orderRelay`、`threadEvent`、team/registry 同步方法。**逐方法对照表先写进 plan**，差异点（Root 侧多 `metas.get` 等）作为 role 参数 | −150 行 |
| C3 Identity 收口 | `updateLocalAgent(id, fn)`（7 处 `local.set + publishAgents`）、`routeAgentOp(address, local, relay)`（rename/alias 三件套）、`HostNames` 纯函数（别名集合 + legacy + 去重规则一处） | −70 行 |
| C4 Teams 访问器 | `rosterOwners` 访问器（19 处 kv 读）、`closeLocalMembers(pred)`（三个 quarantine 循环） | −50 行 |
| C5 `OwnerAuth` | `ownsCancellation`/`ownsHumanOrder` 与 `cancel`/`reportAsOwner`/`answerClarification` 的 owner 判定合一 | −20 行 |
| C6 server Route 元数据 | Route 增加 `auth: "operator" \| "loopback" \| …` 与可选 `body` 校验；dispatcher 统一校验；4 处手写 operator 头去掉 | −80 行 |
| C7 supervisor | `RetiringGroups` 类（三个 Map + 惰性清理）；`kill → filter → save` 一处 | −40 行 |
| C8 protocol 共享模块 | `isLoopbackHost`（统一语义：`127.0.0.0/8`、`::1`、`[::1]`、`localhost`；Web 的 `.localhost` 后缀并入）；`resolveDaemonEnv()`（地址+token+端口，**端口读 `config.port`，修 pi/connector 写死 4777 的 bug**）；`uploadAttachment(request, path)`（MIME 表一份）；`sseFrames(res)`；别名显示（无 zod 子路径） | −150 行，修 1 bug |
| C9 S4/S5 服务 | C1–C4 之后按 v9 规则抽 `services/names.ts`（Identity）与 Teams 服务；依赖清单 >15 则推迟并记录 | 搬移，单列 |

每段一笔 commit；全量绿再下一段；行为逐字不变（C8 的端口 bug 与回环语义统一是有意变化，各配用例）。

## 6. 阶段 D：测试（branch `round-94d`）

D1 `tests/helpers.ts` 增加 `useCleanup()`、`withHome()`（自动临时目录与清理），机械替换手写 cleanup 栈与 `mkdtempSync`（预计 −600 行）。
D2 推广 `harness/pair.ts` 的 `rootChild`，与 `tls-helpers.startEnrolledChild` 合一。
D3 合并：TLS 续期三份 daemon 级文件 → `tls-renewal.test.ts`；roster 小文件并入 `team-roster.test.ts`；backfill 夹具抽到 `tests/fixtures/backfill.ts`。合并前对每个文件 grep 其 `#NNN`/§4 条目，确认仍被钉住。
D4 读私有字段的测试（`observer-read`、`thread-state`、`order-recovery-readiness`、`host-assignment-relay` 等）改为行为断言，能改则改，改不动的在 commit 里点名。
D5 固定 sleep → `waitFor`（不省行，省墙钟）。

## 7. 明确不做 / 等人

- 不做：协议语义（除 §0.2 断代）、TLS 信任规则、授权规则、用户可见文案的改变；全仓重写；DI 容器。
- `linkedParent` 负缓存、跨 Thread 批量 flush、列表预裁剪列：等测量。
- 等人：worker 限定范围 token（v9 拍板 b）；teams G2/G3。

## 8. 与「减半 / 100×」的关系（诚实口径）

本轮性能目标是**消掉每单重复的工作**（COMMIT 跨回调合并、事务内只问一次、每 socket 一次写），按记账报告；不宣称全仓 100×。减量来自删除（§4，预计 −1,500 行含脚本）与去重（§5，预计 −600 行）以及测试脚手架（§6，预计 −1,000 行以上）。

## 9. 独立评审（2026-12-08，`ecc:architect`，只读对码）

| # | 严重度 | 发现 | 处置 |
| --- | --- | --- | --- |
| C1 | CRITICAL | A1 的 `lastSeq` 记忆漏了 `importPage`（同一 savepoint 内插入行）与 `deleteThreads` 两个写入点，会撞 `UNIQUE(thread_id, seq)` | **不做记忆**：`Store.appendEvent` 返回分配的 seq，daemon 用返回值（替换路径保留「投影时的 lastSeq」，因 `finishTracking` 会追加嵌套事件）；`exportEvents` 用同一条语句读出的待导出行定 last。每事件 `MAX(seq)` 5 → 1 |
| C2 | CRITICAL | B1「删非 strict compat relay」前提错：`assignmentRelayMode` 只在测试夹具 + TLS 时为 strict，compat 是生产跨 Host 派单的唯一路径 | B1 只删 `flushBackfillLegacy` 与 Root 侧 `threadBackfill` handler；`backfill` 脏集合保留 |
| C3 | CRITICAL | A2 改 `setImmediate` 后，同一 poll 阶段其他回调的普通 `transaction()` 变成组内 savepoint，提交后动作延迟；不经闸门的副作用（`team-sync.json`、`teams.json`、spawn/kill）先于 COMMIT，fail-stop 前提不再成立 | A2 降为**实验项**：普通 `transaction()` 遇到开着的组先 `commitGroup()` 再 BEGIN（只有 `group()` 能加入组）；组有上限（事件数/时长）；模块加载时保存真实 `setImmediate`（vitest 假计时器）；A/B 不显著则撤回并记录 |
| I1 | IMPORTANT | 既有缺陷：嵌套失败且 SQLite 已整体回滚（FULL/IOERR）时 `grouped` 仍为真，下一次 `group()` 重新 BEGIN，排队的 `commitGroup` 提交新事务并放出已丢失事件的帧 | 嵌套 catch 中 `grouped && !db.isTransaction` → 立即 `onGroupFailed`（fail-stop）；配用例 |
| I2 | IMPORTANT | A2 闸门持有时长无上界；「两条消息同一 tick」用例在 ws 8.23（`allowSynchronousEvents`）下不证明任何事 | A2 门禁加闸门持有时长；用不同 socket 构造用例 |
| I3 | IMPORTANT | 提交后动作在事务外，事务内记忆命不中；每次追加各排一次 `exportEvents` 与 `syncExportLag` | 删掉追加时排的 `syncExportLag`（导出自己同步积压，失败路径也同步）；同组同 Thread 的导出按脏集合去重（任何回滚清空集合，重复排队无害）；`imported_signature` 改为记住「上次确认一致的文件签名」（仍每次 stat，外部改动照常发现） |
| I4 | IMPORTANT | A6：测试在同一 Supervisor 存活期间改文件；调用方修改返回对象后写回 | 按文件 stat 签名（mtime/size/ino）缓存，读返回 `structuredClone`，`writeAtomic` 成功后才更新缓存 |
| I5 | IMPORTANT | B1 的 CLI feature 门禁保护的是 CLI↔daemon HTTP 版本差（远端旧 daemon），不是 peer 协议；`requireFeature` 还服务 `caller-auth-v1` | `/api/health` 增加 `protocolVersion`；CLI 只检查一次，用它替代早期 feature 检查；`requireFeature` 函数保留 |
| I6 | IMPORTANT | 断代会卡住 `cafe update`（拒绝协议变更），全网升级期间分裂 | 写升级步骤（发版说明 + doctor/错误提示：用 npm 重装或 `cafe update` 的显式参数），见 handoff |
| I7 | IMPORTANT | C8 统一回环判断若并入服务端 remoteAddress/Host 头判断会放宽授权 | C8 只统一**客户端**的地址判断；服务端 `isLoopback(req)` 与 Host 头校验不动，配用例 |
| M | MINOR | A3 用「首帧 cork、`process.nextTick` uncork」，不改闸门接口，`finally` 保证 uncork；A5 计数易错 → 用「已知为空」标志（stage 置非空，remove 与任何 ROLLBACK 置未知）；A4 前提更正（全开时每事件 O(M) filter）、冷却在缩容后复位、投影路径返回字节数、有订阅者保留 Set 快照；B2 schema 保留 `pins` 并忽略；B1 删 `replace` 写进发版说明；C2 各 role 信任模型差异列入逐方法对照表；D3 合并文件注意并行与隔离；C8 端口 bug 可提前独立提交 | 全部采纳 |
