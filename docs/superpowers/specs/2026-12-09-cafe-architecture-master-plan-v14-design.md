# Cafe 架构演进总纲 v14（Round 98）

日期：2026-12-09。前篇：[v13](2026-12-09-cafe-architecture-master-plan-v13-design.md)（§4 下一轮、§5 等用户、§10 实测）。状态：草案 → 独立评审（§9）→ 实现（as built 与实测见 §10）。

## 0. 用户拍板（2026-12-09，Round 98）

1. 优先级不变：性能 > 技术债少 > 算法好 > 好维护 > 代码量少；「代码减半」「100×」是方向不是硬限。
2. **严格 assignment relay 与 roster CAS/ack：删除**，把各自唯一有价值的保证并进默认路径（§3.A）。
3. **允许协议 4 断代**（L10 改 Host 之间的线格式）。所有 Host、pi/omp/Claude Code 会话、Web 标签页一起升级/重启。
4. spec 写完、独立评审通过后直接实现；每阶段一笔提交；全部做完本地合并 main 并推送 origin。
5. 台账只给建议（handoff 里纯文本），不直接改 `ledger/ISSUES.md`。

## 1. 测绘（三路只读审计，2026-12-09，main @ Round 97）

### 1.1 创建路径（L9）

- 属主 Host `createOrderInner`：先写 `order.created`（tracking 建立、无决定），`await route()`，再写 `order.routed{decision, deadlineAt}`，然后每个目标一次 `dispatch → commitAssignment` 写一条 `order.assigned{assignment}`。
- 组提交按微任务收口：`to:`/`needsHuman`/澄清路径一次 COMMIT、3+N 行；走路由器的路径在 `await` 处切开，**2 次 COMMIT、2+N 行**（N = 目标数）。
- `order.replaced` 已经是「一条事件带 decision + assignments」的形状，读者（`reduceOrder`、`applyThreadState`、`recover`、`assignmentsOf`、relay proof、`missingOwnerEvidence`）都认它；`order.created` 不带这些。
- **路由窗口**：`order.created` 先落盘让 Web/CLI/pi 显示「路由中」，并让并发追问拿到 `thread_busy`、取消能找到它。LLM 路由最长 10 s，Root `route/decide` 最长 60 s。**这个窗口不能去掉**（审计结论：去掉要另造内存预约与锁，且崩溃时客户端看到 RPC 错误而不是失败的 Thread）。
- `route()` 的前五步（escalation、follow-up 捷径、显式 `to:`、广播、团队前门）是同步的；只有最后的路由器调用需要等待。

### 1.2 复制（L10）

- 推送：每个事件每个接收方一帧 `thread/event`（Root→子按 `from`/`targets`/父 Host 选；子→Root 全部，TLS 只发自己的；直连按 `linkTable.peersOf`）。帧在组提交后由出站闸门放行。
- 修补：`Replication`（228 行）+ daemon 约 260 行 + store 约 70 行：dirty 集（kv `replicationDirty`）、2 s 重试、`flushBackfill` 三遍（dirty → `pullLagged` → `askAhead`）、Root 的 `pullFromChildren`/`pullFromChild`、`thread/replication-state`（`ahead`/`behind`）、`thread/replication-hint`、`replicationTouched`、`replication-dirty`、`persistentLag`。
- **游标写**：`replication_cursor` 只由 `advance` 写（每次一条 INSERT…ON CONFLICT + 一条 `origin_seq_max.applied` UPDATE）。推送从不写游标，所以任何一次拉取都会对该 Thread 每个 origin 写一次「结算」——即使全部事件都已持有。这就是 Round 97 剩下的约 562 次游标写的来源：子 Host 每周期 `askAhead`（Root 那一刻的 `maxSeq` 比子 Host 高，因为推送还在路上）和 Root 的 `behind` 拉取（与子 Host 的推送赛跑）。
- 结论：**「推送 + 事后比较位置 + 拉取补」本身就是在用多次往返和写来猜「对方收到没有」**。对方直接确认收到，就不需要猜。

### 1.3 读（L11）

- `node:sqlite` `DatabaseSync`，一个连接读写共用（WAL、512 条语句缓存）；没有 worker。
- 读端点都要经过 `projectTaskMetas`/`threadView`，它们合并内存状态（`liveActivity`、`tracking`、在线 peer、mirror）；纯 SQL 的部分是 `listThreadsByCreation`/`listIn`/`listInByActivity`/`listByParticipant`/`childrenForParents`/FTS/`readEventsPage`/`channelStats`。
- 搜索的 `catchUp()` 会开写事务（读里有写）。

### 1.4 启动迁移

- 没有 schema 版本号。每次打开 Store（含 CLI）都跑 12 处「探测列 → ALTER」与 kv 标记判断；daemon 启动再跑 7 处（状态文件、WITHOUT ROWID 重建、JSONL 导入、follow-up 投影、启动修复……）。列探测的 8 处没有「旧 home」测试。

## 2. 杠杆与取舍

| # | 杠杆 | 收益 | 风险 | 本轮 |
| --- | --- | --- | --- | --- |
| A | 删严格 relay 与 roster CAS；roster 发布改成单写者 + 有确认的请求 | −约 450 行产品、−约 600 行测试；少一个模式；`publishPending` 在生产上第一次有真实含义 | 低 | 做（§3.A） |
| L9 | 初次指派并入创建/路由事件 | 同步路由：每单 1 行代替 2+N 行；LLM 路由：2 行代替 2+N 行；每单少 N 次 `order_assignments`/`event_assignments` 写 | 中 | 做（§3.B） |
| L10 | 按对端确认的日志传送（每对端一个已确认位置），替换 dirty/askAhead/pullLagged/hint/touched/replication-state/周期拉取；一提交一帧；游标并入 `origin_seq_max` | 删约 450–550 行；游标写从「每次拉取每 origin」降到「每对端每 2 s 至多一次」；空闲为零；帧数按提交而非按事件 | 中–高 | 做（§3.C） |
| L10b | `final-accepted` 只带引用 | TLS 每单每副本少约 1.2 KB | 中（十几个读者要按引用取正文） | 做，放在 L10 之后（§3.D）；时间不够则写明推迟 |
| L11 | 只读 worker 连接服务纯 SQL 的列表/搜索/分页 | 负载下读延迟与写解耦 | 中 | 先量；在 L9/L10 之后按数据决定（§3.E） |
| M | `PRAGMA user_version` 迁移阶梯 | 已升级的库启动时跳过全部探测；旧库一路升上来、不需人工；迁移代码离开热路径 | 低 | 做（§3.F） |
| T | 测试整理：共享信封/Meta 夹具、删被替换机制的测试 | −数百行 | 低 | 做，随各阶段 |
| ✗ | participants 改键 | −3.3% 页，但每次 meta 写前的读变全表扫描 | — | **否决**，不再议 |

## 3. 设计

### 3.A 删除严格 relay 与 roster CAS

**严格 relay**（`relayMode: "strict"`、`assignment/preflight`、`assignment/relay`、`assignment-relay-v1`/`assignment-receipt-v1`、`assignmentRelayFixture`）：

- 删除。默认路径已有它要防的检查：`verifyRelayProof`（创建/指派事件与 body hash 对得上、属主 Host 一致）、`recordRelayProof` 回问属主「这个指派还有效吗」、TLS 下 `writeRecordedEvent` 的来源校验与 `missingAssignmentEvidence`。它独有的「目标 Agent 持久回执」由 `durableAssignments`（客户端队列 + `order/assignment-accept`，#257）承担，这部分是生产功能，**保留**。
- `OrderAssignmentReference.relayMode` 删除（协议 4；旧行里的该字段在解析时被丢弃，`bodyHash` 不包含它）。

**roster CAS/ack**（`team/rosterAck`、`team/rosterState`、`team-roster-ack-v1`、`RosterCas`、`planRosterAck`、`rosterCursor`、kv `teamRosterCas`/`rosterRootIds`、`TeamRecord.roster*` 字段）：

- 删除。一个 roster 只有一个写者（拥有该目录的 Host，`rosterOwners` 保证），revision 只增（`max(now, prev+1)`），`rosterSupersedes` 就是全部规则，不需要 CAS。
- 默认路径缺的那一条补上：子 Host 发布 roster 由 `notify` 改为 `request(team/upsert)`，Root 在组提交后才回答（出站闸门），子 Host 记下「Root 已确认的 revision」。`teamPublishPending(dir)` = 该目录下任一 roster 的当前 revision 未被确认；`team sync`/`team start` 的 HTTP 回答先有界等待在途的发布（`ackTimeoutMs`）。失败记日志，重连时把本 Host 的全部 roster 重新发一遍（原有逻辑）。
- 搬迁（relocation）用的 `rosterRootId` 由 supervisor 自己按目录哈希生成（它原本就有这条后备），不再依赖 kv `rosterRootIds`。

验收：全量通过；`team-sync`/`team-relocate`/`team-sessions`/`host-assignment-relay` 通过；新增「子 Host 的 `team sync` 在 Root 确认后报告 published」测试。

### 3.B L9：初次指派并入创建/路由事件

**形状（协议 4）**：

- `order.created` 增加可选 `decision`（公开决定，不含 variants）、`assignments`（`OrderAssignmentReference[]`）、`deadlineAt`。**同步就能定下路由时**（escalation、follow-up 捷径、`to:`、广播、团队前门、`needsHuman`），只写这一条。
- `order.routed` 增加可选 `assignments`。**要等路由器时**，照旧先写 `order.created`（保留「路由中」窗口、`thread_busy`、取消），路由完成后写一条带全部初次指派的 `order.routed`。
- 之后的指派（unicast 回退、ack 超时重派、澄清重试、恢复后补派）照旧写 `order.assigned`。

**一个读者入口**：`@cafe/protocol` 增加 `eventDecision(event)` 与 `eventAssignments(event)`，分别对 created/routed/replaced（与旧的 assigned）返回决定与指派。以下读者改用它们，不再各自枚举类型：`Store.assignmentsOf`/`assignmentsIn`（`order_assignments`/`event_assignments`）、`event-columns` 的 `assignmentId`、`recover` 的指派表与 `savedRoute`、`reduceOrder` 的 `order.routed`/created 分支、`applyThreadState`、`followup-outcome` 的 `emptyRoute`、`verifyRelayProof`（`assignmentEvent` 可以是 created/routed/replaced/assigned）、`missingOwnerEvidence`（created/routed 带指派时：只许公开引用、属主一致）、`consumeRecordedEvent` 的依赖键、`rememberAfterAppend`、Web `foldLive`/Conversation/Live、CLI `describe`。旧的三条事件形状继续可读（已有 home 的历史）。

**实现**：初次指派复用替换路径已有的「先 `prepareAssignment` 全部目标、一条事件写入、再逐个 `deliver`」，`dispatch` 只服务后来的指派。恢复时，带指派的 created/routed 与 replaced 一样走 `needsDispatch`（`armFromState` 统一）。`finalizeReplay`「路由前重启」分支保留（旧日志、以及 LLM 窗口内崩溃）。

**收益**：同步路由每单少 1+N 行、`order_assignments`/`event_assignments` 写不变（行数同）；LLM 路由少 N 行。预计写页 −10% 以上（v13 §1.2 离线估算 −12%）。

**验收**：`order-authority-baseline` 的序列改为新形状；golden fixtures（`journal-answers`、`order-recovery-answers`）**不改**照样通过（旧形状可读）；`causal-reorder`、`host-event-auth`、`host-assignment-relay`、`escalate`、`followup-*`、`clarification-*` 通过；新增：带指派的 created 在 TLS 跨 Host 上被暂存/放行、恢复后补派。

### 3.C L10：按对端确认的日志传送

**模型**：每条 Host 链路（子→Root、Root→子、直连）是一条**有序日志传送**。发送方的 `events` 表 rowid 是全序（本机落盘顺序，也是本机的因果顺序：TLS 下暂存的事件只有在证据到齐后才落盘）。

- **发送**：组提交后，出站闸门放行时，把本组要发给同一对端的事件合成**一帧** `thread/events{events: env[], upTo: rowid}`（`upTo` = 本帧覆盖到的发送方 rowid）。选哪些事件发给谁的规则不变（Root→子：`from`/`targets`/父 Host；子→Root：全部，TLS 只发自己的；直连：`peersOf`）。
- **接收**：按顺序 `recordEvent`；整帧处理完（含暂存）后记下 `received[对端] = upTo`；每个重试周期（2 s）或积累 64 帧时回一帧 `thread/events-ack{upTo}`。应用抛出非 `RpcError` 的异常时不推进（对端会重发）。
- **确认**：发送方收到 ack 后写 `link_positions(peer_host_id, acked_rowid)`（WITHOUT ROWID，每对端每 2 s 至多一行 UPDATE）。
- **追赶**：链路（重）连并握手后，发送方从 `acked_rowid` 起按 rowid 分页读 `events`，按同样的规则选事件、成帧发送，直到追上当前最大 rowid，**在同一个同步步骤里**切到实时推送（不会漏也不会乱序）。追赶期间实时帧对该对端只排队不发。
- **新加入的参与者**：某对端第一次与一个 Thread 相关（例如一单指派到它）时，它之前没收过该 Thread 的历史。接收方在收到事件时检测空洞：`origin_seq > applied + 1` → 立即向**同一对端**拉取该 `(thread, origin)`（保留 `Replication.pullThread`，只用于补洞，不再周期跑）。拉取对端给完仍补不上的空洞结算到对端位置（v13 规则不变）。
- **游标并入 `origin_seq_max`**：`replication_cursor` 删除；结算只是 `UPDATE origin_seq_max SET applied = MAX(applied, ?)`。`lag()` = `max_seq − applied`，只用于指标。
- **删除**：dirty 集与 kv `replicationDirty`、`markBackfill`/`saveBackfill`/`flushBackfill`、`retryReplication` 的拉取部分、`askAhead`、`pullLagged`、`persistentLag`、`pullFromChildren`/`pullFromChild`、`thread/replication-state`、`thread/replication-hint`、`thread/replication-dirty`、`replicationTouched`、`replicationHints`、`childForOrigin`（链路已知对端）、`deliverReportToRoot` 的 dirty 标记（改为：Root 离线时报告照常落盘，重连追赶会送达）。
- **保留**：`thread/events-since`（补洞）、`pending_events` 因果暂存、`order/relay`（指派投递仍带证明；只带引用推迟到「证据等待」设计，见 §4）。
- **单帧多事件对客户端**：Customer 订阅与 UI 标签页的帧不变（客户端协议不动，除版本号）。

**为什么更好**：确认是「对方收到」的直接证据，取代「事后比较位置再拉」的猜测；空闲时没有任何周期工作（没有活动就没有 ack）；断线恢复是一次有界的顺序读；丢推送（链路在线时应用失败）由「不确认 → 重发」覆盖，不再需要 Root 的提示与位置交换。

**验收**：`replication-lost-push`（改写为：应用失败不确认 → 重发；断线期间的事件重连后送达；TLS 只收自己 origin 的约束不变）；`direct-links`、`tls-child`、`tls-bootstrap`、`stop-during-replication`、`causal-reorder`、`uplink-superseded`、`e2e`；新增：空闲 10 s 内零帧零写；追赶与实时切换不丢不重（并发写入下）；帧数 = 提交数 × 对端数。多 Host 压测 7 文件 × 4 路 × 3 轮与 main 对照。

### 3.C′ L10-lite（本轮实际做的部分，按 §9 收窄）

1. **一提交一帧**：同一次出站放行里发给同一 Host 对端的 `thread/event` 合成一帧 `thread/events{events: env[]}`（协议 4）；接收方按顺序逐个走原来的处理。客户端（Customer/UI/SSE）帧不变。
2. **游标并入 `origin_seq_max.applied`**（迁移阶梯 v2）：`replication_cursor` 删除，迁移时先把游标折进 `applied`（只有游标的行以 `max_seq = 0` 插入）；结算只在位置真的前进时写（`UPDATE … SET applied = ? WHERE applied < ?`）。拉取到的已持有行不再产生任何写。
3. 其余修补机制（dirty、askAhead、persistentLag、提示、位置交换）本轮不动。

### 3.C″ L10 完整版（下一轮，按 §9 #1–#11、#17）

位置由接收方持有、与事件同组提交；发送方日志位置单调（rowid 地板）；相关性来自持久的 `thread_hosts`；go-back-N；永久失败越过并计数；live 事件无位置；直连 live-only；首帧带 origins 摘要；空洞跨周期才拉。做完后才能删 dirty/askAhead/hint/位置交换，并做 L10b（`final-accepted` 按引用）与 `order/relay` 只带引用。

### 3.D L10b：`final-accepted` 只带引用

- 线上与库里 `order.final-accepted{agentId, assignmentId, replyEventId}`，不再复制 `text`/`attachments`。
- **Host 读者**（搜索、`final_answer` 列、附件行、history、resume-results、`projectOrderResult`、follow-up、`applyThreadState`、`reduceOrder`、`latestFinalReplyByTime`）：在 daemon 一个地方「水合」——`hydrateAccepted(env)` 按 `replyEventId` 主键点查被接受的回复，返回带正文的视图；`orderReplyView` 之前调用。
- **客户端视图**：发往 Customer/UI/SSE 的事件在出站编码处水合（客户端代码不变）。
- `matchesAcceptedReply` 退化为「被引用的回复存在且属于同一指派」。
- 前提：被接受的回复必在 final-accepted 之前落盘——TLS 下由 `missingAssignmentEvidence` 保证（已有）；明文下由 L10 的有序传送保证（同一发送方的 rowid 顺序）。
- 若实现中发现水合会让某条热路径多一次点查而得不偿失，按数据决定是否推迟，并写进 §10。

### 3.E L11：读移出主线程（先量）

- 先在 L9/L10 之后用 `perf-p99` 重测负载下的 snapshot/列表延迟，并用 `--profile` 看主线程里读的占比。
- 若纯 SQL + JSON 解码占读请求主线程时间的一半以上：开一个只读 worker（`worker_threads` + 自己的 `DatabaseSync` 只读连接），服务 `list*`/`childrenForParents`/FTS 查询，返回行；主线程只做 `projectTaskMetas`。worker 只看到已提交的数据，这与出站闸门「回答只在提交后发出」一致。
- 否则不做，写明数据。

### 3.F 迁移阶梯

- `PRAGMA user_version`：当前完整 schema 定为版本 1。打开时 `user_version >= 1` 跳过全部列探测与 kv 标记判断；否则按顺序跑现有的幂等探测（行为不变），最后设为 1。以后的 schema 变化加一级（版本 2、3…），每级一个函数。
- 本轮新加的变化（L10 删 `replication_cursor` 并把位置并入 `applied`、加 `link_positions`；删死 kv `teamRosterCas`/`rosterRootIds`/`replicationDirty`）作为版本 2。
- 验收：带旧数据的 home 启动测试（版本 0 → 2；版本 1 → 2）；已在版本 2 的库启动不执行任何 `PRAGMA table_info`。

## 4. 下一轮（本轮不做）

1. `order/relay` 只带引用：接收方在证据未到时挂起投递（与 `pending_events` 同一机制），需要一个「投递等待证据」的设计。
2. 合并 `delivered`/`acked`：高风险，先不碰。
3. Identity/Teams 服务化（依赖数仍超标）。

## 9. 独立评审（2026-12-09，`ecc:architect`，只读对码；4 CRITICAL / 10 IMPORTANT / 4 MINOR，全部采纳，优先于 §2–§3）

| # | 级别 | 发现 | 处置 |
| --- | --- | --- | --- |
| 1 | CRITICAL | L10：`events` 是 `event_id TEXT PRIMARY KEY`，无 AUTOINCREMENT；删掉最新的 Thread 后 rowid 会被重用（`deleteThreads` 已为搜索水位与镜像游标做过钳制），按 rowid 的传送位置会永久跳过新事件 | L10 完整版改为「接收方持有的位置 + 单调日志位置」（rowid 地板：删除事务里记下 `rowid_floor`，追加时显式取 `max(floor, MAX(rowid))+1`），**移到下一轮**（§3.C′） |
| 2 | CRITICAL | L10：Root→子的「相关」取自内存 registry（`fanOutToChildren` 按 `registry.get(id).host`），子 Host 重连追赶时它的 Agent 还没注册，相关事件被跳过且位置越过它们 | 相关性必须来自持久数据：落盘时写 `thread_hosts(thread_id, host)`（创建者、指派的 `targetHostId`、父 Host）。下一轮 |
| 3 | CRITICAL | L10：帧 k 应用失败后继续应用 k+1 并确认 `upTo(k+1)`，覆盖了失败的事件；链路不断就永不重发 | 下一轮设计为 go-back-N：应用抛错即停止该对端、回报位置，发送方从该位置重新追赶 |
| 4 | CRITICAL | L10：`synchronous = NORMAL` 下断电可丢最后几组已提交（已确认）的事件；发送方以为已送达，永不重发 | 位置由接收方持有：与事件同组提交写 `received_from(peer, pos)`，握手时由接收方告诉发送方从哪开始；删 ack 帧与 `link_positions`。下一轮 |
| 5 | IMPORTANT | L10：新相关的 Host 对从未见过的 origin 不会发现空洞 | 首帧带该 Thread 的 `origins[{originHost, maxSeq}]`（`events-since` 已返回）。下一轮 |
| 6 | IMPORTANT | L10：「一见空洞就拉」会把 v13 修掉的瞬时空洞问题带回来 | 保留「跨过一个周期仍在才拉」（`persistentLag`）。下一轮 |
| 7 | IMPORTANT | L10：追赶会把子 Host 自己的事件发回去；编码不同的同 id 事件抛普通 Error 会卡死链路 | 发送方跳过 `originHost` = 接收方的事件；接收方先按主键 `holds`；冲突记日志并越过。下一轮 |
| 8 | IMPORTANT | L10：一个永久失败的事件（暂存满、冲突）会堵住整条链路 | 区分可重试（SQLITE_BUSY）与永久（容量、冲突）：永久的记日志、计入健康指标并越过。下一轮 |
| 9 | IMPORTANT | L10：心跳等 live-only / unlogged 事件没有 rowid | 帧里携带无位置的 live 事件，不重试、不影响位置。下一轮 |
| 10 | IMPORTANT | L10：追赶→实时切换在组事务未提交时读会读到未提交行；实时帧排队无界 | 只读到「已放行的最后 rowid」；追赶期间丢弃实时帧（它们在库里）；缓冲超阈值回到追赶。下一轮 |
| 11 | IMPORTANT | L10：直连成员关系只在内存 | 直连（ADR-0004）明确为 live-only、尽力而为、无位置；Root 日志是唯一持久路径。下一轮 |
| 12 | IMPORTANT | L9 漏列的读者：`consumeRecordedEvent` 触发列表缺 `order.routed`；`dependentThreads` 只收一个 assignmentId；`retryFailedClarification` 只认 `order.assigned`；外来 `order.failed` 路径；澄清 created 分支提前返回；created 带决定须拒 variants；`assignmentEvent` schema；`rememberAfterAppend` | **全部照做**（§10.1 B） |
| 13 | IMPORTANT | L9：初次指派合成一条事件后，缺 Host 绑定的目标不能让整单失败；`dispatch-start`/`dispatch-verified` 顺序；tracking 应先于创建事件；恢复时带指派的 created/routed 也应走 `needsDispatch` | 缺绑定的目标不进 `assignments`，由 `dispatch` 照旧 `fail-target`；**tracking 先建、再写创建事件**（写失败则撤销 tracking 并恢复内存 meta）；恢复分支**保持** `order.replaced` 才走 `needsDispatch`——旧日志的 created + assigned 一直走 `armAck`，按日志形状改变恢复语义不一致，不做 |
| 14 | IMPORTANT | L10b：明文下拉取按 origin，`final-accepted` 可能先于被接受的回复到达，且明文无暂存；搜索追赶会跳过无正文的行；还有若干直接读原始 JSON 的读者 | L10b 依赖有序日志（L10 完整版），**移到下一轮** |
| 15 | MINOR | L11：FTS 读前要 `catchUp()`（写）；每个连接 64 MiB cache + 256 MiB mmap；长读阻碍检查点 | 写进 §3.E：搜索在主线程先追赶；worker 连接用小 cache |
| 16 | MINOR | 迁移阶梯：`user_version > SCHEMA_VERSION` 应拒绝打开；每级与版本号同一事务并在事务内重读；v2 删 `replication_cursor` 前把游标折进 `applied` | 照做 |
| 17 | MINOR | 接收方按序消费但合法跳过的位置应同组推进 `applied` | 下一轮（与 L10 一起） |
| 18 | MINOR | 文中自相矛盾：L9 的 `order_assignments` 写不变（§3.B 对）；行数「3+N」「2+N」；「帧数 = 提交 × 对端」不准；`deliverReportToRoot` 的 `report_pending` 契约；帧大小无上限 | 已改正文；帧大小上限进下一轮 |

**本轮 L10 的范围因此收窄为 L10-lite（§3.C′），完整的日志传送按上表重写后下一轮再评审。**

## 10. as built 与实测

### 10.1 按批次

- **A**（`e7d7d95` + `447503f` + `767ca7d`）：照 §3.A。另据代码评审：搬迁也先等 Root 回答再报 `publishPending`；Root 的 `team/upsert` 回答它持有的 revision，子 Host 只在 ≥ 自己发出的 revision 时记为已确认；Root 断开时清空确认表。
- **F**（`b12deba` + `5a3c9a3` 中的护栏）：版本 1 = Round 97 为止的全部探测；版本 2 = 游标并入 `applied`、删 `replication_cursor`、删死 kv。`user_version` 大于本版本时拒绝打开；各级与版本号在同一 `BEGIN IMMEDIATE` 里、拿到写锁后重读版本。
- **B / L9**（`5a3c9a3`）：照 §3.B 与 §9 #12/#13。与 spec 的差异：
  - 一个 Order 的初次路由若同步可知（escalation、follow-up、`to:`、广播、团队前门、`needsHuman`、澄清回答），只写一条带 `decision`/`deadlineAt`/`assignments` 的 `order.created`；要等路由器的写 `order.created` + 带 `assignments` 的 `order.routed`。
  - tracking 先于创建事件建立，创建事件经 reducer 落到状态里（被暂存事件的重放也能作用到它）；创建写失败时撤销 tracking、恢复内存里的 Thread、删掉为它写的私有记录（`ownerDelivery.remove`，代码评审 #2）。
  - `causal-reorder` 改为暂停目标的 `order.delivered`：创建事件带着指派、relay 又带着创建，不再有能越过创建的事件。
  - 恢复时 `armFromState` 仍只对 `order.replaced` 走 `needsDispatch`（§9 #13 处置）。
- **C′ / L10-lite**（`25ab4b3`）：`Peer.notifyBatched` + `thread/events`；接收方 `onHostEvents` 逐个应用、单个失败记日志不影响其余；协议 4；README「Upgrading to protocol 4」。
- **E / L11**：按 §3.E 先量，**不做**（数据见 10.2）。
- **D / L10b、L10 完整版**：推迟（§9 #1–#11、#14）。

### 10.2 实测

- **写入**（`perf-p99 --pages`，480 单 / 3 Host，与 main 交错 2 对）：写语句 59,919 / 61,207 对 74,215 / 75,499（−19%）；COMMIT 2,932 / 3,165 对 3,597 / 3,940（−19%）；事件行 5,598 对 7,522（−26%）；Thread 行 UPDATE 1,137 对 1,449（−22%）；写页 63,670 / 65,375 对 65,902 / 70,003（−3% / −7%）。页降得少：剩下的页主要是每事件的索引与 Thread 行，事件 JSON 变大（带指派）抵消了一部分。
- **吞吐/延迟**：负载约 35 的一对：吞吐 77.2 对 58.0 单/秒（+33%），往返 p50 125 对 184 ms（−32%），p99 493 对 427 ms；负载 85–118 的一对噪声过大（38.6 对 42.6），不下结论。
- **L11 的数据**（`--profile`，负载约 70）：主线程忙碌时间里，snapshot 与列表的读合计约 2%（`snapshotView` 0.9%、`listThreadsByCreation` 1.1%）；`commitGroup` 包含 37%，SQLite `run`（以 COMMIT 为主）自身 43%，`receive` 20%。读延迟 200–300 ms 是在事件循环里排在 COMMIT 后面，而 worker 仍需主线程若干轮来解析请求、投影和回答，排队消不掉。**结论：不做 L11；下一个杠杆是 COMMIT 本身**（每提交的页、或把写者整个移出主线程）。
- **多 Host 压测**（7 文件 × 4 路 × 3 轮，与 main 交错，外部负载 60–100）：分支 0/4、3/4、4/4，main 2/4、0/4、4/4；失败的用例与失败方式两边相同（`team-sessions`「projects child work」第 566 行等待超时、`direct-links` 追赶、`replication-lost-push` 两个方向）。负载降到 70–80 时 `team-sessions` 单文件交错 5/5 对 5/5，「late result report」4 路并行 4/4 对 4/4。
- **门禁**：typecheck；全量 332 文件 / 1,961–1,966 条，每次 2–5 条随负载变化的偶发（单独重跑与 main 同条件均通过）；`routing:eval` 67/67；`authority-drill` 11/11；web check + build；`test:release` 19/19。
- **代码量**（对 main）：packages +480/−821（净 −341），tests +298/−712（净 −414）。第一次两边都净减少。

### 10.3 下一轮的入口

1. **L10 完整版**（§3.C″，按 §9 #1–#11、#17 重写后先评审）：接收方持有位置、单调日志位置、持久的 `thread_hosts`、go-back-N；做完再删 dirty/askAhead/hint/位置交换，并做 L10b 与 relay 只带引用（也消掉代码评审 #5：广播的 relay 证明随目标数平方增长）。
2. **COMMIT 成本**：每提交约 20 页；先用 `sql-pages.ts compare` 离线比较 Thread 行（`meta` JSON 整行重写）与事件索引的方案，再考虑写者线程。
3. 测试夹具：31 个测试文件各自手写信封构造器，可收成一个 `tests/fixtures/envelopes.ts`。

