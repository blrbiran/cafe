# Cafe #319：架构演进总纲

本文供维护 Cafe 的人和 agent 使用。当前选择是 [路线 A：内核先行、受控切换权威](../superpowers/specs/2026-12-05-cafe-kernel-consolidation-design.md)，以其 K0–K4 为实施依赖。另见 [Round 65 的存储证据](../superpowers/specs/2026-12-04-cafe-core-architecture-design.md)、[首个 Order 切片](2026-12-04-order-storage-slice.md)及[模块收敛与性能验收细则](../superpowers/specs/2026-12-04-cafe-module-consolidation-design.md)。本文不是生产迁移手册；未实现的设计和容量目标不代表当前发布能力。

## 目标与选型

Cafe 面向单机和小团队，应该可以长期无人值守运行。历史增长不应拖慢新单；断线、普通重启、缓存或搜索投影落后不应要求人来修；授权、交付、关闭和显示状态各有一处可信实现。维持现有 CLI/MCP/Web/Connector/Barista 的用户功能，而不是承诺旧二进制、旧存储布局或所有内部字段永远可互通。不引入多租户、跨 Host 共识、远程 SQL 集群、物理分片或全量历史内存镜像。

## 当前状态（Round 103，2026-12-10；本节优先于下文的旧描述）

- **最新一轮**：[v17 总纲](../superpowers/specs/2026-12-10-cafe-architecture-master-plan-v17-design.md)（Round 103）。协议 **6**、schema **8**：已接受答案只带引用（`replyEventId`，读侧 `Store.hydrate`）；删除记录原因（`manual` 是终局，`retention` 可修复）；删掉派生表 `events_totals` 与每事件触发器（确定性写页 −6.04%）；`listByParticipant` 由 `IN` 改 `EXISTS`（10k Threads 55.9→1.8 ms）；`cafe update` 升级前备份 + 回滚拒绝 + `/api/health.schema`；路由内一次 `TeamView`、`isOpenStatus` 单一谓词。下一步见 v17 §4：relay 只带引用（需等待证据）、`daemon.ts` 查询/投递切片、运维指标。
- **v16 第二阶段**（Round 102，协议 5 / schema v6）：Host 间按接收方位置的日志传送；拉补路径删除；恢复投递改为路由就绪即投递。多 Host 现场观察（`replication.links` 的 stalled/repairing/orphanUnresolved/repairExpired 长期为 0）仍是等人事项。


下文写于 Round 77–80，那时 JSONL 仍是权威。此后的实际进展以逐轮总纲为准（v6 → v14，`docs/superpowers/specs/2026-12-0*-cafe-architecture-master-plan-v*-design.md`），要点：

- **一个权威：`cafe.db`。** Round 85 起事件以 SQLite 为权威；Round 95 起 `sessions/*.jsonl` 是单向异步镜像（运行时不读回）；Round 96 起 daemon 自有状态（Supervisor 的 specs/进程组/写权限/搬迁/team sync、team rosters、成员路径授权）也在 `cafe.db`，一种状态一张表，旧文件一次性迁移后保留为 `*.migrated`。不迁的只有配置与密钥（`config.yml`、`operator.key`、TLS）和可丢的缓存（`runtime-probes.json`）。
- **持久等级：`synchronous=NORMAL`**，用户暂不考虑断电安全（v11 §10.4 实测 FULL −14%）。
- **写路径**：同一回调一次 COMMIT（分组提交 + 出站闸门 + fail-stop）；跨回调分组实测更慢、不做（v11 §10.2）。写放大按逐语句计页（`perf-p99 --pages`）治理，Round 96 每单写页 −36%（v12 §10）。
- **协议**：Round 94 断代到协议 2；Round 97 断代到协议 3（删掉协议 2+ 必然具备的功能门；Thread SSE 带 `id:` 作为续连游标）；Round 98 断代到协议 4（Host 之间一提交一帧 `thread/events`；初次指派随创建/路由事件）。
- **schema 版本**：Round 98 起用 `PRAGMA user_version` 的迁移阶梯（当前 2）；新的 schema 变化加一级，不改旧级；库版本高于程序时拒绝打开。
- **只在夹具里打开的功能已删除**（Round 98）：严格 assignment relay、roster CAS/ack。roster 发布是带确认的请求（单写者、revision 只增）。
- **复制（Round 97，v13 §3.1）**：`origin_seq_max.applied`（无空洞位置，触发器维护并向前追）；已追平的 Host 空闲；链路在线时丢失的推送靠每周期「触及过的 Thread」的位置比较补回；TLS 链路上 Root 的拉取按子 Host 鉴权、只要其自己的 origin。Round 98：拉取游标并入 `applied`（只在前进时写）。下一步是按对端确认的日志传送（v14 §3.C″，评审已列出它必须满足的 11 条）。
- **读不移出主线程**（v14 §10.2 实测）：读只占主线程约 2%，读延迟是排在 COMMIT 后面；下一个杠杆是 COMMIT 本身。

## 已由用户拍板的决定（2026-12-05）

1. **产品定位：C 形态。** 按产品化发布设计版本协商、显式迁移状态、可观测性、资源上限和切换前回退；跨代升级允许**一次停写 + 人工确认**。启用新权威并产生新写入后，不承诺无损回退；零接触自动升级不进第一优先级。
2. **目标库持久等级：可配置，默认 `synchronous=NORMAL`。** 可经 `store.synchronous: full` 切 FULL；健康页与文档显示实际模式。NORMAL 不承诺断电后的最后提交仍在；FULL 的承诺以支持环境的真实同步与设备验证为前提。两种语义都要验收，同持久等级才比较速度；不先应用到当前元数据库。
3. **切换后 JSONL 不要求「写入后立即可读」。** JSONL 作为旧代只读导入源与异步审计导出；外部脚本改用 API/CLI。切换前在迁移门禁里盘点和通知任何依赖 `sessions/*.jsonl` 的脚本。
4. **本轮交付到「规格独立评审后直接实现第一片」。** 第一片是 [K1b 四项前置证明](../superpowers/specs/2026-12-05-k1b-prerequisite-proof-design.md) 中的 A（写者互斥与写者清单）。其余项按该规格顺序推进。

| 路线 | 取舍 |
| --- | --- |
| 长期新旧共存 | 可以独立升级 Host，但要维护双协议和兼容授权语义；不选。 |
| **一次协议断代，分段重构** | 独立验证各段，到切换日协同升级。按协议版本拒绝旧 daemon，明确提示升级；不长期保留转换层。**采用。** |
| 干净重写 | 容易漏掉真实宿主的取消、重启、精确历史和权限细节；不选。 |

现行事件权威仍是 JSONL（[ADR-0003](../adr/0003-threads-in-jsonl-metadata-in-sqlite.md)）；SQLite 负责元数据及部分不能从事件重建的事实。下文的权威库是目标，不改变当前启动或写入行为。

允许不兼容不等于允许丢数据，也不等于现有授权检查可以删除。迁移准备期间只在独立、明确不是生产的 home 演练；生产以停止旧写入、备份、核对、单次选权威为单独门禁。切换后若已有新写入，不能回退到旧快照或丢弃新数据；没有验证过的反向迁移就只支持向前修复。协议代际、运行时的真实能力（例如 OMP/Pi 对话差别）以及离线直连三者互不等价；删除的是旧协议分支，不是后两种产品行为。现有 `packages/cli/src/update.ts` 的 `cafe update` 会拒绝协议号不一致的准备包，不能拿它当跨代升级入口。切换演练使用人工安装已验证的同代软件包，先让旧写者全部退出；正式切换规格须给出各 Host 和客户端的安装、版本拒绝及恢复步骤。

## 目标结构：一个运行进程，清晰的模块依赖

先在 TypeScript 工作区内划分模块、约束依赖，而不是规定必须新建多少 npm 包。`daemon` 负责组合依赖和启动/关闭；入口调用应用服务，应用服务调用纯规则和窄存储接口。任何模块不依赖整只 `Daemon` 对象。保留现有公开入口和打包，不新造通用消息平台。

| 模块 | 职责及边界 |
| --- | --- |
| Wire / DTO | 严格验证外部输入，声明协议方法和出站视图，浏览器可用类型不引入 Node。不能把持久路径、凭据或内部私有负载当 DTO。 |
| Order 规则及应用层 | 只共享已证明语义相同的状态转移，以明确的时钟、引用事实和授权结果为输入。给出待提交事实和后续动作，但不直接发包、开进程或读盘。重启按当前持久证据重新协调，不能执行历史副作用。授权策略使用已验证的身份、来源、角色和持久证据；拒绝不确定输入。 |
| 本地存储 | 每 Host 一个 SQLite WAL 权威库；事件、影响正确性的投影、涉及该事件的接收去重与待发动作以事务提交。全文搜索、报表、JSONL 审计导出独立追赶；DB 不在将来向多个可写库做跨库事务。 |
| 投递 / 传输 | 续连、复制、待发重试和背压。保留边缘路由、Root 在线中继、离线直连与补齐。同 Host 投递现有可见性和权限不变。业务状态不从 WebSocket 是否成功发送推断。 |
| 名册 / 运行时 | 根据最后一次应用的名册、主动停止和 TUI 占用计算想运行的成员；进程适配器声明真实能力，编排不推断宿主事件。保留各 runtime 的会话、权限、取消及重新接单契约。 |
| 查询与接入 | 查询按访问范围提供准确结果或明确的摘要/未知状态。CLI/MCP/Connector/Web 共享结构化结果、流帧和错误契约；文案、交互、退出码、等待预算由各入口拥有。 |

举例：某个 Thread 已有十万事件，客户再次发单。派单使用当前 Order 和精确 assignment 的索引，不解析之前的十万事件。提交后待发动作可以重试；收件、ACK、runtime 已真正开始分别留下证据。客户随后取消时，以所属 Daemon 的关闭事实为准。几周后按旧 Order ID 查结果，查询只返回那张单的精确证据；如果用户要求完整记录，仍需要读取并传输完整记录，不能拿摘要冒充。

## 现状诊断：按代价和依赖排序，不按文件大小拆

Round 76 的只读测绘（独立子代理，静态分析）给出可核对的规模与耦合证据：

- `Daemon` 有 **349 个方法、128 个声明实例字段**；最大的方法是 `createOrderInner`（350 行）、`bindAgentMethods`（299）、`onChildDaemon`（180）、`updateMeta`（161）、`recover`（154）。
- 最强耦合是 Order 的「接单 → 派单 → 记录 → 恢复」：`createOrder` 跨越多个提交边界；`commitAssignment` 在安装凭证后回调 `consumeRecordedEvent`，可同步重放暂存拒绝或关闭；事件与 tracking 互相调用（12 / 23 处直接调用）；恢复依赖启动顺序并重建实时计时器。
- 优先复用现成边界：可注入的 `Router`、`RulesRouter`、路由提示、摘要、事件过滤/重放筛选、事件准备和 Follow-up 投影。只有确实不需要 I/O 的部分才抽成纯函数。
- Web 不导入 daemon 实现；`@cafe/protocol` 的 `./cafe-file`、`./client` 是含 Node 依赖的子路径，不应进浏览器。CLI 绕过 daemon 包根直接用 TLS 内部源码，Connector CLI 直接打开 `Store` 写入；daemon 虽不 import CLI/Web 源码，仍依赖 worker 可执行文件和 Web 构建产物。把这些依赖放回启动装配或明确的接入端口，不开新的通用内部 API。

1. **先拆业务承诺与副作用。** `createOrderInner` 同时解析调用者、选当前轮次、搬附件、写 owner 事实、调用路由、记日志和派工。普通创建在异步路由前已可见；替换必须在路由及预检成功前保留旧单。`close` 又在 append 前清理 tracking。切成可观察命令，而非从 9 千行的 `daemon.ts` 搬出一个同样依赖整只 Daemon 的类。以提交前后、迟到事件、进程恢复是否被同一规则保护来验收。
2. **其次消除请求随历史增长的主线程工作。** `Store.appendEvent` 派单验证通过 `getOrderAssignment` 解码全日志，缺失也付同样代价；`orderResult` 与 Agent/Observer declines 多次读取精确历史。候选先以唯一键和窄事实覆盖成功、缺失、冲突，再用稳定的双键页和增量聚合覆盖列表。先量读行/字节、写放大、冷启动和 p99；索引没有消除的阻塞才考虑交给单存储 worker，队列与复制成本一并计入。
3. **把传输拥塞留在传输层。** 四套客户端分帧可以共享字节解析，不能合并各自退订、重试和授权。两个服务端 SSE 写流和 Root 补齐需要独立的条数及字节上限；慢 UI 重连可重取，可靠投递只能凭持久收件进度释放。吞吐先靠减少无关视图、正文和往返，不先换编码或传输协议。
4. **把宿主差异限制在适配器。** 名册的一次协调只计算一次目标成员，并只补未运行且非主动停止/TUI 持有的成员；需要确认已运行的实例与实际授权再考虑收敛启动循环。保留 Pi/OMP/Codex/Claude 的真实取消、会话与写权限差异，不在 Supervisor、CLI 和插件各模拟一套宿主状态机。
5. **用行为保全证明减量。** 先把重复夹具和状态组合集中；真实 HTTP、WS、跨 Host、重启、权限和已安装的 runtime 保留各自能证明的事实。统计净产品行/测试行、重复的状态 owner、每次验证启动的进程和 CI 耗时。主要减量应来自删除已替代的语义和最后的旧代写路径；未测到可删一半，不按配额删。

默认优先 1→2；纯分帧、同授权读侧和夹具可独立做，但不能抢占当前提交边界的验证。上线前以长期自动恢复、容量和数据完整性为门，不以 LOC 或单个热点的倍数代替。

## 容量、性能与验收

- 点查按 `eventId`、`(orderId, assignmentId)` 或对应唯一证据键做索引查找。翻页用稳定键游标，成本由页大小决定；完整读取至少与输出字节成正比。热状态只与活跃任务和明示的队列上限有关，历史可能显著超过内存。
- `registry` 普通增量按改动的行数持久化；全量快照另计。团队、频道聚合先消除同一请求重复扫描，再根据量测将热点改成增量投影。Web 实时合并以字节、队列和可见页面为界，断线有可检测的缺口及重取路径，不能默默丢事件。按测量优先减少往返和重复负载，不用降级 TLS 或放宽权限换吞吐。
- 容量矩阵是**拟定验证负载，不是支持上限**：单机和三 Host；空闲/1/32/128 并发 Order；热 Thread 从 100 到 100,000 个事件、库从 1,000 到 100,000 个 Thread；分别跑短回复、长结果、显式扇出、断线积压、慢浏览器及历史超过分配内存的冷读。最近页、深页、精确证据、整单正文分别计时，不混成一个平均值。
- 每个实验固定 Node/SQLite、机器/文件系统、种子、并发和负载，标记缓存热/冷、编排时间和外部 runtime 时间。记录 p50/p95/p99、满足 p99 约束的持续吞吐、CPU/每单、峰值 RSS、event-loop 延迟、WAL 峰值与每单磁盘/网络字节、失败及积压。比较臂串行；短负载看回归，历史负载看斜率。收集至少五轮热测试，记录离散度；有充足样本再报尾延迟。第一版预算冻结由修正的基线决定；在此之前，进程中断/语义门一律硬门禁，性能结果是报告而非稳定的 CI 时间断言。
- 同持久等级才比较提速。旧 JSONL 普通追加不显式同步；SQLite 元数据的设置不是整单的持久承诺。对比进程中断语义前先测两臂；FULL 没有等价旧臂时就分别报告，不能跨承诺相除。已有单文件开关 fd/攒批微测改变了确认边界，不能当作生产路径候选。100× 值得追在长 Thread 点查等局部热点，不能拿微基准替代端到端；Round 65 的 500k 事件实验中全量 SQLite 读反而更慢。
- **源码定位的下一批候选（尚未量化）。** `Store.appendEvent` 的 assignment 冲突检查与 `missingAssignmentEvidence` 共享全 journal 扫描；先验证精确键的命中、冲突、缺失和恢复证明，不让落后索引成为授权证据。短搜索/FTS 失效有全历史回退；普通 B-tree 不会加速任意子串匹配，需独立对照短查询语义和可检测的不完整结果。深页逆扫距离取决于游标位置，不将旧字节偏移升为公共游标。Follow-up 投影的 1 秒巡查、附件重试的空队列写入、SSE 写队列和每连接去重集合需在空闲/慢端矩阵里分别测，有证据才改调度。
- **把端到端时间拆开记（Round 76 确立）：** 入口到提交、提交到收件、收件到领取/进入 runtime、结果到订阅端可见；模型时间单列。不可丢的 Host 投递与可重取的 UI 实时流分别定预算；先省往返与重复负载，再考虑编码或压缩；不得以降级 TLS 或放宽权限换吞吐。
- **已定位的历史增长热点。** Round 75 热读（Node 24.22.3/macOS arm64，9 次）：100→10,000 条事件，assignment 命中 0.171→12.30 ms、缺失 0.154→11.88 ms；200 父项高扇出中位 167.8 ms。Round 73 的独立试验只把热的当前 Thread 截断臂从约 669 ms 降到 2.43 ms；不覆盖 exact 历史，另一 exact 实验改动并列选择后改变了结论。**这些是局部基线与候选证据，不是产品提速或 p99。**

## 如何删代码和测试

基线 `574f477` 的静态审计覆盖工作区源码、入口、发布脚本和测试引用。候选约 80–95 行直接死代码，约 300–500 行可通过已定位的重复实现净减（含直接删除）；尚无证据支持短期减少一半。搬文件不计，生成代码单列，删除旧协议和权限旁路必须在各自的迁移或替代测试过门后计量。优先收敛事件与恢复中已证明等价的规则，再统一 SSE 帧解析、精确结果 DTO、CLI/MCP 等待事实、运行时共用能力。不能为了抽象而让不同授权调用者进入同一信任路径。

**Round 76 重复实现盘点（静态估算，不是已实现净减）。** 下表挑出可逐项验证的例子，不把不同授权入口或故障边界合并，也不与旧基线估算相加：

| 重复 | 位置 | 净减 |
| --- | --- | --- |
| SSE 响应生命周期（两个写流） | `server.ts:1442`、`server.ts:1517` | 15–20 |
| Agent 运行时的排队 ACK/heartbeat/移除 | `serve.ts`、`bridge/barista.ts`、`bridge/session-host.ts`、`pi-extension/cafe.ts` | 20–30 |
| 原子写临时文件 + 宽容 JSON 读 | `cli/connector.ts`、`cli/extension.ts`、`connector/state.ts`、`config.ts`、`supervisor.ts` | 11–16 |
| CLI/MCP 凭据文件创建与校验 | `cli/main.ts:96/125/140/2767` | 17–22 |
| 本地路径附件上传 | `cli/artifacts.ts`（参考）、`mcp.ts`、`pi-extension/cafe.ts` | 10–15 |
| CLI/MCP 关闭后等待委派报告 | `cli/follow.ts:320`、`mcp.ts:221` | 12–16 |
| 结果 DTO 与 reply/report 渲染 | daemon `readOrderResult`（参考）、CLI、MCP、`CafeClient`、pi | 10–14 |
| Connector 状态日志事实 | `cli/connector.ts:405`、`daemon/connector-status.ts` | 8–12 |
| HTTP 错误解析与呈现 | `connector/client.ts`、`web/api.ts`、`cli/errors.ts` | 8–12 |
| 别名优先显示地址 | `cli/main.ts:1195`、`web/display.ts`、daemon | 8–10 |
| 客户端 SSE 帧迭代 | `protocol/sse.ts`（参考）、connector、MCP、CLI tail | 6–10 |
| URL 组装与端点分类 | `daemon.ts:1062/1094/3589/3642/9181`、`web/api.ts`、`protocol/urls.ts` | 6–9 |
| Registry 记录变换 | `daemon.ts` snapshot 与增量路径 | 4–8 |
| JSONL 记录容错解码 | `store.ts:681/708/730/750/1093` | 4–7 |
| 指数退避算术 | `client.ts`、web store、connector、supervisor | 3–6 |

**明确不合并的「看起来重复」**：HTTP / Agent / Observer 的精确结果读（授权不同）；精确 decline / meta decline / observer 预览（证据范围不同）；HTTP 准入与 WS 初始化；直连 / 子→Root / Root→子中继（准入方向不同）；Root 快照 / 子 `registry/sync` / 版本增量 / Web 增量；精确 Order 状态与整 Thread 任务状态；CLI/CLI-MCP/Pi 的等待终止策略（取消语义不同）；heartbeat 租约 / 传输 keepalive / SSE ping。把它们合并会模糊信任边界。

测试按“输入和前置事实 → 要守的承诺 → 谁会在何处观察到失败”归类。先共享 CLI spawn、TLS enrollment、fake runtime 清理和最小 Thread 夹具。已有独立断言的状态判断只在规则层跑完整表，入口测试验证解析、授权、传输、呈现差异。源码正则先确认是否在守产品行为，必要时用行为测试替代，不因难写而删。保留 TLS 信任隔离、真实 runtime/安装包、跨 Host、崩溃点、取消、exact ID、快照权限和非空运行证明；不把并发负载失败误判成重复。260 个测试文件中的夹具减量是静态估计，尚无实际节时数据。

**Round 76 测试盘点（271 个文件、33,397 行；11 个 helpers/fixtures、869 行）。** 夹具层可先做，不改任何断言：

- 内进程 daemon 启动：1 个共享 `startDaemon` + 23 处直接 `runDaemon`；停止/重启配方在 5 个文件重复（含 3 对在 `followup-recovery`）。
- Node CLI runner：14 个 suite 里 18 个包装定义（`cli.test` 一个文件 4 个）。
- `mkdtemp` 调用点 209 处、107 个 suite；`waitFor` 文本命中 697 处、97 个 suite，另有 3 套实现。
- TLS enrollment 有 2 套完整实现（`tls-helpers.ts` 已是共享版）；TLS/HTTP 传输另有 leaf 读取器、SPKI 提取、raw HTTP collector 各 2 份。
- 进程启动大户：`cli.test` 约 120–135 次、`config-keys` 约 40、`update` 约 25–35、`bridge`/`codex-tui` 约 40–50、supervisor 系各 15–35。
- 合成负载：`store.test` UTF-8 矩阵 57,600 行、`store-assignment-inbox` 4,999 行、`sse-slow-reader-baseline` 约 6 MiB。
- 断言重复：分配回执/重启 4 个独立边界（应各留一条）；TLS fail-closed 10 处分布在 10 个不同边界（大部分应留）；手动续证 2 处可合并。

**切换后可退役的旧存储测试**（跟随旧机制，不是现在删）：`k1b-byte-witness`、`k1b-witness-proof`、`k1b-recovery-baseline` 的格式相关部分，`store.test` 的 JSONL 读写块，以及 `final-reply-backfill` / `final-report-backfill` 中只测试普通启动修旧数据的部分；仍需覆盖的格式输入移到离线导入测试。同 ID 恢复、隔离范围、Heartbeat 可见性、搜索/参与者结果、精确关闭选择用新权威的等价夹具承接。`sse-slow-reader-baseline` 的「背压后继续排队」断言则在独立的 SSE 修复片替换，不等 K4。

## 实施次序及退场条件

| 阶段 | 交付和过门条件 |
| --- | --- |
| 基线与独立快赢 | 修正存储基准的重复 eventId，断言实际索引行数等于确定性的 40,000 条可索引事件，且扫描与索引查到相同的已知命中。团队、频道列表各自的一次请求中，最多执行一次相同作用域的 outcome 聚合；用多名册、逐频道计数及变更后再次读取测试，不引入跨请求缓存或 API 变化。 |
| **K1b-p 四项前置证明（本轮起点）** | 按 [前置证明规格](../superpowers/specs/2026-12-05-k1b-prerequisite-proof-design.md) 顺序做 **A 写者互斥**（含生产写者清单）→ **B 大帧/旧断尾三态** → **C Host 单向补齐** 与 **D 提交后无原响应重试契约**。每项有对应的真实入口或边界证据、负对照；B 另须区分完整、证实未写与未知。任一项未过 → 不接真实创建/续单。 |
| K0/K1 精确证据与命令边界 | 先把精确关闭选择收敛到名义化的读取接缝；其次做 locator-free 变更集、提交重验和提交后发布。不把只读接缝算作 #321 的完成。 |
| 查询和恢复（#323） | 区分监听、命令恢复、投递就绪和非关键投影追平；先解决会导致错派的关闭、领取和版本判断，不扫描无关历史。深分页和精确缺失有界、可测。 |
| K2 域及测试（#325/#327） | 用真实实时及重启证据证明规则等价后再共用；对比存量协议行为矩阵，保留权限、真实进程、网络及崩溃分层。每删一条断言，记录替代覆盖。 |
| K2 传输、适配与视图（#328/#329/#330 及后续） | 规范来源游标和重复/缺证处理，逐一收敛 CLI/MCP/Bridge/Web 消费。Web 保留精确历史、对话优先和中英行为；改交互另评。 |
| K3 #321 SQLite 候选与演练 | [切片规格](2026-12-04-order-storage-slice.md)列出真实生命周期、导入对账和中断判据；独占临时 home、严格导入、同持久等级性能，独立验证断电。不碰 live home。默认 NORMAL、可配 FULL；健康页显示实际模式。 |
| K4 断代切换 | 新旧协议拒绝矩阵，含 daemon/agent/CLI/MCP/Connector 入口和版本提示；人工确认后停写排空、全量备份、对账、单权威标记、再启动整网。离线旧数据解释器不进入正常启动路径。切换前盘点依赖 JSONL 的外部脚本。 |

**旧路径退役条件（每一条都要写进对应阶段的退场记录）：**

| 旧路径 | 退役条件 |
| --- | --- |
| K1b 的 JSONL 提交见证、路径锚点、兼容恢复 | K4 切换完成、旧 JSONL 写路径下线后；保留「同 ID 恢复 / fencing / 幂等」作为新权威的公共契约。 |
| `Store` 的整文件读、反向扫描、tail 读取 | 只有使用它们的查询（精确关闭、恢复、分页、搜索回填）全部改为新权威的等价实现并通过同夹具对照。 |
| CLI 相对路径 import `daemon/src/tls/*` | `@cafe/daemon` 包根导出 TLS 绑定最小面，或 CLI 经由 HTTP/协议完成同一操作。 |
| `noLock` 与测试专用写入 helper（`commitPendingEvents`） | `noLock` 已退役，同代受管租约、失败清理和重启接管有覆盖。`commitPendingEvents` 等真实入站补证、追加后清理前中断、同 ID 重放成功后再退役，同时核对包根消费者。 |
| 旧协议分支 | K4 拒绝矩阵通过后。 |

每阶段评审前从 [handoff §4](../handoff/handoff.md#4-decisions-you-must-not-silently-undo)和适用 spec 把受影响规则绑定到可执行验证。不把历史笔记中的旧决策与后续替代规则同时当现行合同。最少检查所有权与身份、生命周期及重新领取、精确历史与可见性、直连补齐、名册及权限、所有入口及 release 真实宿主。阶段级可回退指 **切换前的代码** 或隔离环境，不承诺切换后的数据可倒退。

### 把重构收益落实到工作量与退场证据

按受 Git 跟踪的 `packages/*/src` 与 `tests` 统计，Round 72 起点约 40.9k 行产品 TS/TSX 和 32.4k 行测试本体（266 个文件；不含声明、夹具和生成物）。Daemon 包约 18.1k 行。用这个口径追踪净减，每片注明删掉的是哪套状态、兼容分支或夹具；仅改变文件归属不计。不要按文件大小决定删代码的顺序。

| 先收敛的路径 | 目标工作量与删除凭据 |
| --- | --- |
| 接单、派单、关闭、恢复 | 先按命令划出准备、重验、提交、发布，以精确证据作边界。依次做普通 assignment、创建/续单与替换、取消与关闭；分别守住私有资料、附件和级联。再抽实时与重启都等价的状态转换；无法从日志重建的状态有独立 owner。由相同故障轨迹证明可删分支，不以一个大 reducer 取代协调。 |
| 历史、列表、搜索 | 点查和缺失由索引定位；深页按排序键再取一页，不按跳过的页数线性增长。列表按页读取窄事实，高扇出用增量计数、索引存在性和范围边界，不解码无关正文。搜索、频道摘要等独立追平，有预算和显式不完整状态。用实际读行/字节、空间和写放大淘汰为每次请求扫全量的实现。 |
| Root/直连、SSE、CLI/MCP/Connector/Web | 先统一纯分帧、精确结果结构和持久递交证据。链路仍保留授权、续连、等待及取消差异。系统的可丢 UI 通知走缺口重取；不可丢递交保留待发记录和确认进度。测订阅视野内字节、最老待发年龄、慢端队列和控制帧延迟，不能用断开所有慢端冒充恢复正确。 |
| 名册与进程 | Supervisor 统一所需/观测状态、重启退避、进程收尾和故障归因。Pi/OMP/Claude/Codex 仍由适配器声明实际能力，TUI 接管和人显式停止继续有效。用空闲唤醒、进程数、长跑峰值 RSS 和恢复时间决定是否合并定时工作；在线并不等于可执行。 |
| 测试与退场 | 用“同一承诺、同一故障、同一观察结果”识别重复；先共用夹具，再把状态组合下沉到规则测试，保留真正区分入口的测试和少量整单故障轨迹。删除时指出保留断言，并证明它仍能抓住原缺陷。旧协议和 JSONL 可写路径等 K4 过门才删；离线解释器不在普通启动。 |

独立源码审查给出的首批具体退场对象（其余条件未验收）：

1. `Store.appendEvent` 的 assignment 检查调用 `getOrderAssignment`，同步读取并解码整个 Thread。一次 replacement 可重复扫描。K1 先记录工作量，K3 用唯一键对照命中、缺失、冲突和异常恢复，K4 才退役旧校验。Agent/Observer 已对同一 journal 的精确结果和 decline 共用一次取证。待验证剩余尾扫的有界替代，分别保留原提问者授权、Observer 名册频道和裁剪上限、HTTP 返回形状。最大 `at` 与最后 append 选中的回复可能不同，替代路径须对账现行选择。
2. CLI `follow`、CLI `tail`、MCP 与 Connector 已共用 `CafeSseDecoder`。保留入口各自的终止、重试与权限证据。两条服务端 SSE 仍忽略 `res.write` 返回值，Root 补齐仍先物化窗口再发。背压验收同时限制读盘和排队字节，验证真实慢端重新连接后可重取，以及授权过滤的持久进度。缺证待处理时旧 `{}` 只表示旧请求结束。
3. 名册的目标成员已经有 `desiredMembers`；先核对中断 sync 恢复与普通 restore 是否重复遍历已启动成员，再合并收集逐成员启动失败的逻辑。TUI 占用、重连窗口、进程组退出和写范围预检继续各自有证据。`Store.commitPendingEvents` 只见于测试引用，产品走校验缺证的 `replayAssignmentEvents`；先用真实入站验证缺证暂存、补齐、清理前中断及同 ID 重启，再核对导出兼容范围，才删测试专用的旧写入 helper 和对应断言。

把端到端时间拆开记：入口到提交、提交到收件、收件到领取/进入 runtime、结果到订阅端可见。模型时间单列。先固定数据、版本、耐久与对照，再用实测冻结每段 p99、CPU/单、峰值 RSS 和最大队列；同时记录按负载规模的曲线。CI 优先守确定性计数/预算（处理多少条、读多少字节、允许积多少数据、游标是否前进）；机器相关的尾延迟在固定测试机跑重复负载再作为发布门。完整正文不可低于输出大小成本；最值得追 100× 的是本可索引定位或做增量的工作，而不是把整个系统的时间相除。

无人值守是恢复合同：可重试的使用同一身份和 ID，落后的派生数据可有界续跑，持续饱和则背压而非无限积压；执行是否发生不可判定时不自动重跑。把“能读健康、能接单、能投递、视图追平”分别呈现。只有权威冲突、数据身份不明或计划内切换需要人决定；常规现场无需在两套可写实现间选择。

## 本地集成后的工作清单与验收（方案草案）

Round 77 合入本地 `main` 后，K0 的精确关闭读取、K1a 的普通 assignment 提交路径及同代受管写者互斥已有各自的验收证据。B 只有隔离的普通创建帧取证。C 的三链路负对照、D 的进程内身份隔离、Discord 已知原单恢复分别记账。实际写入仍以 JSONL 为权威，生产切换及退役在 K4 单独验收。

**沿一张订单看设计。** 客户发单后断线，服务端只按认证身份和请求键裁决原单。提交的 assignment 固定收件范围。即使 Root 重启或确认丢失，待发记录仍能找回同一事件。目标 Host 确认的是应用已持久接收，runtime 是否领取及是否开始有独立证据。Web 恢复连接时可按授权范围补齐，或明确重新获取快照。这样，新接入的 Connector 或 runtime 只实现自己的入口与能力适配，接单、派单、恢复的规则仍由内核拥有。

| 顺序 | 可交付的切片 | 放行条件 |
| --- | --- | --- |
| 1. C，Host 发送义务 | 用已提交 assignment 固定精确目标。先持久预留，再写入取证，确认后进入待发。认证来源、目标身份、原事件和数据代际可从重启恢复。 | 真实的子→Root、Root→子和离线直连分别验证明文与 TLS。覆盖断线、失去 ACK、进程中断、关闭后重放和满载。Root 对上游的确认以自己的持久接收和可恢复的下游义务为条件。接收暂存仍负责缺依赖，写入套接字成功只确认传输层的写入。 |
| 2. D，请求裁决 | 用不能创建 Order 的独立操作查持久记录。记录已验证身份、版本化有效请求指纹、原 ID 和响应进度。Connector 在 POST 之前保留选中 Thread、`/new` 决定和附件 ID。 | 隔离 HTTP、已注册 WS 和 Discord 假平台把响应丢在真实边界，按原单 ID 和实际执行次数对账。已证实未写才可在前置条件重验后沿原 ID 继续。未知、过期、旧服务端降级、改正文或改附件、凭据撤销各自有确定行为。跨 Host 通用重连仍依赖 C。 |
| 3. 接真实写入 | 以已验证的 A 同代受管写者互斥为起点，待 B 覆盖实际接线的输入预算且 C、D 过门后，先接创建与续单，按安装 → 重放 → 允许发送启用恢复。随后依次做替换、取消与关闭、逐子单级联。 | 首单无投影行、前轮已关闭、附件归属、私有资料、迟到 receipt 和部分级联中断都有同一原 ID 的证据。验证覆盖被阻断范围以外的正常接单。 |
| 4. 查询、传输与运行时 | 验证完整、截断、精确历史三种查询的增量算法。再独立做慢 UI 恢复、名册协调和运行时生命周期收敛。 | 稳定的分页键、并列选择、授权范围和查不到的证据可对账。积压以条数、字节、年龄和并发度设限。名册按目标状态协调，实测 TUI 接管、重连和写范围校验。 |
| 5. 候选与投产 | 隔离 SQLite 候选复用同一命令合同，用一份事务写入事件、正确性事实和待发动作。生产切换前准备严格导入、停写对账和旧写者隔离。 | 进程中断、物理断电及同级耐久性能分别验证。生产切换需独立授权。切换成功后下线旧可写 JSONL 路径、临时见证及旧协议分支。 |

### C 与 D 的首轮故障矩阵

| 故障点 | C 应观察到的行为 | D 应观察到的行为 |
| --- | --- | --- |
| 已预留，写入尚未开始 | 待发义务可重开。取证证明未写前，该义务维持等待裁决。 | 查询只读。证实未写且前置事实仍匹配，才允许沿原 ID 继续。 |
| 已写部分帧，无法证明完整 | 停在受影响范围，保留原 ID、证据和占用额度。 | 返回结果未知，继续保留原请求键及附件映射。 |
| 已完整追加，进度或原响应尚未持久化 | 重启从有界证据恢复应发原事件，按原目标发送。 | 重启后返回准确原定位。只有可证明的原响应才原样返回。 |
| 对方应用了事件但 ACK 丢失，或响应已落盘但断线 | 使用原事件重投，收件方返回已应用，journal 和执行次数不增加。 | 同一有效 principal 取回原响应。变更指纹冲突，过期或无法协商则保留未知。 |
| 进程再次中断、额度耗尽或凭据被撤销 | 旧义务与控制帧仍可推进。失去授权的范围保持可诊断。 | 拒绝新增占用。已有且仍授权的原键可查。撤销不抹掉事务事实，也不再授权读结果。 |

### 先验证工作量，再冻结发布预算

- **点查和列表。** 以精确键定位 assignment 和结果证据。请求固定时，把无关历史增到 100,000 条，比较读取行和正文解码字节是否仍在同一预算内。对首页、深页、缺失和越权分别计数。父项完整视图可维护按 Thread 和精确 Order 的计数、未关闭证据和最大关闭时间。截断视图保留原选择窗口和并列规则。插入、删除、换父项和中断重建都需要测写放大，重建期间显式报告未追平。
- **传输和资源。** 先量正常及故障时每单实际发送字节、往返数、重试放大、队列峰值和恢复用时。对慢浏览器验证缺口重取，对 Host 验证持久收件。Connector 已限制启动读流并发，但仍读入整份 outbox，未完成项不受条数或字节上限约束，状态变更会同步重写整文件。D 的容量验收要覆盖新消息与恢复并发、满额时旧记录继续追读，以及未决项在进程重启后仍可见。用固定到达速率积压测试，分别记录计划到达、实际完成、拒绝和超时，使过载等待也计入尾延迟。将空闲 CPU、每单 CPU、峰值 RSS、event-loop 延迟、磁盘和网络吞吐列入同一批对照。若消掉历史扫描后仍由同步 I/O 阻塞，再评估单存储 worker，计入跨线程复制和排队。
- **操作预算。** 在固定 runner 串行比较负载，先出基线与规格，冻结可支持的并发、历史规模、p99、可持续吞吐和恢复预算。CI 以处理行数、字节、队列、进度及结果对账作为判据。发布另跑冷启动、混合长跑、过载恢复和安装包，按同一持久等级比较。100× 只用于满足相同合同的热点对照；代码减半仍是探索目标。
- **无人值守的验收。** 注入断线、进程轮换、磁盘写失败和投影落后，核对未受影响范围可以继续服务、可恢复积压能归零、内存与队列能回落。健康信息应说明哪些工作可继续、最老积压多久、是否在等待确认或缺依赖。自动重试沿用原身份和 ID，并设退避与并发预算。无法判定执行结果时保留可诊断状态。发布演练还要从备份恢复并核对完整业务状态。

### 用退场条件管理代码和测试

Round 77 合并树的初始规模约 4.15 万行产品 TS/TSX、3.44 万行测试本体（274 个文件）。按 Git 跟踪的 `packages/*/src` 和 `tests/*.test.ts` 统计，声明、夹具、插件和生成物另计。每个切片记下旧实现拥有哪条规则、替代实现和保留的失败证据。文件搬移单独记录。

1. 近期可在一次 Root 手动续证测试里同时验证新连接看到新证书、原 CA 仍可信、证书公钥没变且与磁盘私钥匹配。子 Host 签发、自动续证、peer pin 和 fail-closed 各有独立断言。CLI 启动、TLS enrollment 和假 runtime 可先共用夹具。重启夹具要复用原 Home 和配置，因为现有 `tests/helpers.ts` 的 `startDaemon` 会重新写配置。运行成本按子进程数量、测试墙钟和失败范围计量。
2. 规则层承担状态组合。两条测试只有在输入事实、失效方式和观察到的承诺都相同时，才可共享断言。`tests/store.test.ts` 的 UTF-8 矩阵用了 64 × 900 行，但传给 `readOrderEvents` 的夹具缺 creation，空数组也可以通过现有检查。先补创建记录及非空断言，把 CJK 和 emoji 放到实际块边界并核对 ID、条数、原文。之后再用确定性的跨块小夹具替换大循环。授权入口、真实 Host／runtime、提交中断、安装包及等价性负对照继续给出各自的证据。
3. 优先验证能替代全历史 assignment 校验、全量聚合和旧重放的精确索引、增量视图与同 ID 重放。按同一合同核对结果，并分别量冷读、写入和恢复代价。旧 assignment 校验随 JSONL 写路径在 K4 退场。可独立替换的聚合和测试夹具按各自的对账与故障用例验收后退场。

**离线时的工作范围。** 此轮先整理并复测现有隔离基线、编排 C 和 D 的实施规格与故障矩阵。D 的本地 HTTP、已注册 WS 和 Connector 候选的方案可在 C 验证期间准备，跨 Host 可靠性仍依赖 C。查询对账和测试夹具清单可独立推进。产品行为改动在对应规格经独立审查、由项目负责人确认后实施。真实断电、生产迁移、权威切换及后续推送按各自授权执行。#319 保持开放，其他 issue 在各自替代路径就绪后专项复测。

### Round 78 实施结果

- C 的隔离源端夹具在首个字节前保存一条精确 assignment 义务。`SIGKILL` 后分别核对未写、已完整写、缺 LF、同名换文件。单槽满额保留原义务并拒绝新追加。已审查的下一片是 Root→子 TLS，先补源端与终点的可恢复进度，再做转发和兼容明文。早期接线未通过发送端重启测试，已撤回。 [C 设计](../superpowers/specs/2026-12-06-k1b-c-assignment-delivery-obligation-design.md)
- D 的隔离夹具保存请求作用域、指纹和 B 的原始见证。新进程只读区分证实未写、未知、已提交但无原响应以及原响应已保存。错误身份、过期和修改输入不读 journal，错误 ID 响应不返回。真实 HTTP、已注册 WS、Connector 消费和恢复执行仍待接线。 [D 设计](../superpowers/specs/2026-12-06-k1b-d-request-adjudication-design.md)
- Root 两次手动续证压成一次启动，保留 CA、新连接实际证书、公钥和磁盘私钥的断言。UTF-8 测试显式构造五个字符内部字节边界，并核对精确 Order 读的 ID、条数和原文。C、D 整体继续开放，默认运行路径仍使用 Round 77 的行为。

### Round 79 实施结果

- 浏览器浪费移除（独立于 C/D 门禁）：一次发布只派生一次 UI 视图（零标签页零派生）；健康启动一轮快照；历史回放只在重连成功后按上一连接的应用游标进行，中断由后继接管，死连接的迟到响应丢弃，游标按传输序推进；ring miss 显示持久中英提示，快照不清除。确定性计数验收，无延迟倍数主张。
- D stage 1（夹具）：预约行在追加边界同步结算 `committed`，查询只对 `reserved` 行读 journal；`complete-suffix` 臂从 unresolved 翻为 committed（readBytes 0）。真实 HTTP/WS 接线未做。 [D 真实入口设计](../superpowers/specs/2026-12-06-k1b-d-real-entry-lookup-design.md)
- C 负对照（真实 TLS）：子端 relay 成功响应被精确抑制后，收件行、worker 投递与 Agent ACK 均已持久，owner 仍以 relay 超时失败该单。这是 outbox 切片必须翻转的失败模式，无生产改动。 [C 下一片设计](../superpowers/specs/2026-12-06-k1b-c-root-child-tls-design.md)（§9–§10 为三轮独立审查后的实施门）
- 夹具收敛：两处逐字节相同的 `waitFor` 与两对 `replyOf`/`declineOf` 改用共享 helper，无断言删除。
- 验证：分支默认套件 276 文件、1,685 通过、2 默认跳过；根/Web 类型检查、离线路由 67/67、Web 构建、离线打包安装冒烟通过。本机基线（Node 24.22.3/macOS arm64，9 热样本）：assignment 命中 0.177→21.26 ms、缺失 0.376→32.45 ms（100→10,000 事件）；200 父项扇出中位 ~196–299 ms。局部基线，非产品提速或 p99。

### Round 80 实施结果：总纲 v2 第一刀

- **总纲 v2**：[设计](../superpowers/specs/2026-12-06-cafe-architecture-master-plan-design.md) 与 [实施计划](../superpowers/plans/2026-12-06-cafe-architecture-master-plan.md)。路线 A、JSONL 权威、K0–K4 不变。总纲把目标拆成“单一所有者、有界工作、确定性恢复、可观察退化、行为保全”，并列出 W1–W6、代码/测试减量账本、负载矩阵与 100× 的适用范围。
- **S1 有界 journal 索引**：新增派生的、按 `dev:ino:size:mtime:ctime` 失效的偏移索引，`getOrderAssignment`/`readOrderEvents` 只读匹配行，append 冲突检查复用；文件过大、签名变化、并发写、畸形行、标量行、原地改写均回退原扫描。索引不持久化，删除即可回退。新增 `readLines`/`readBytes` 计数。
- **S2 共享 SSE 有界 writer**：两条 UI 流共用一个写队列；尊重 `write(false)`/`drain`；实时帧按字节与帧数限界，溢出写 `event: gap`（`slow_consumer`）并结束；重放逐帧 `await drain`，健康的大页不会被误判为慢消费者；`endAfterDrain` 有 5 s 强制结束。CLI/MCP/Connector 跳过命名帧，不再把 `gap` 当 envelope。
- **S3 测试夹具**：`tests/cli-runner.ts` 统一 3 个进程测试的 CLI 启动；`daemon-writer-lease` 保留其通用进程启动器（它启动 daemon，不是 CLI）。`sse-slow-reader-baseline` 从“旧 writer 继续排队”的基线改为“有界并显式 gap”的现行行为。
- **未完成**：S4 无用导出分类、S5 authority 证据纯函数抽取、SSE 生命周期去重（共享 writer 已落地，cleanup/ping 仍重复，净行数为负）。代码净减不是本轮结论。
- 验证：最终默认套件 **281 文件、1,724 通过、2 默认跳过**；根类型检查、Web 构建、离线路由 67/67。`perf-query-recovery.ts` 9 热样本：10,000 事件 assignment 命中中位 ~0.042 ms、缺失 ~0.0035 ms（100 事件 ~0.048/~0.0046 ms），对比 Round 79 基线命中 21.26 ms；这是暖索引点查，不是冷读、p99 或全系统提速；200 父项扇出中位 ~172 ms。

### Round 81 实施结果：领域规则第一刀

- [修订设计](../superpowers/specs/2026-12-06-cafe-kernel-extraction-round81-design.md)与[实施记录](../superpowers/plans/2026-12-06-cafe-kernel-extraction-round81.md)。选内核先行：拆出 ThreadMeta 状态转移、摘要/报告格式、普通关闭选择和三个纯证据匹配规则；不移动 I/O、授权门、计时器、缓存和恢复编排。`daemon.ts` 仍是应用边界，并非已经收敛为组合根。
- SSE 两路共享连接生命周期，保留各自订阅、回放、关闭顺序；覆盖阻塞回放期间断连和正常关闭冲洗。另复用一处 roster CLI 夹具、收窄内部类型，最后删去一个严格重复的 freshness 断言。保留真实进程、授权、跨 Host、崩溃和重连测试。
- `Store.findEventById` 用派生索引定位原文，覆盖简单 event ID 比对点，不改变其他 Order 范围。10,000 行／约 2.08 MB 的首行命中，关闭索引 10.99 ms vs 暖索引 0.036 ms（9 样本中位，Node 24.22.3/macOS arm64，一行、实际读 64 KiB）；首次建索引 17.51 ms，100,000 行超 8 MiB 后仍走扫描（约 98.5 ms）。不是冷盘、端到端 p99 或生产容量。高扇出未接线：换历史并列选择规则已被负对照证实会改变结果。
- C/D 现状没有推进：复跑 47 项，包括真实 TLS 丢 ACK 负对照和隔离请求裁决；仍需 C 的两端进程重启与收件未交接正证据、D 的真实入口断点和原 ID 裁决，之后才接真实创建/续单。#319/#321/#323 继续开放。生产仍无 schema、协议或数据权威变化。

### Round 82 实施结果：精确结果查询与单一历史取证

- [设计](../superpowers/specs/2026-12-06-cafe-exact-query-round82-design.md)与[计划](../superpowers/plans/2026-12-06-cafe-exact-query-round82.md)。只读结果组装搬入 `domain/order-result.ts`：HTTP、Agent、Observer 三个入口共享同一结果视图，但各自的授权、源文件绑定、catch-up 与 journal I/O 仍在 Daemon 适配器。`order/resume-results` 的 21 条特例未并入。
- 保留的等价行为由测试钉住：reply 地址只取实时 registry（无历史兜底）；decline 用 registry 再历史地址、只在授权时构造，`started` 仅在 `unavailable` 且为布尔时保留；`finalReplyAt` 取最后追加的 final（含 `at: 0`），窗口无 final 时回退 meta 并继续参与 `taskStatus`；替换旧轮读回 `cancelled`。catch-up 后二次定位的「返回 undefined 沿用旧 meta」「返回不同文件则在任何 journal 读前停止」两分支各有真实入口测试，并做过变异验证。
- 历史轮的两个标记（是否有 report、最后 final 的 `at`）改由 `Store.readOrderResultMarkers` 一趟反向扫描取得，`taskOrderMeta` 不再各扫一次。等价性对着同一 journal 快照：旧路径两次打开可各自看见不同文件长度，合并后只观察一次，差距如实记录。确定性断言：一次历史读取 `readOrderResultMarkers` 调用 1 次、`findLastEvent` 0 次。
- 可观测性：`/api/health.metrics.journalIndex` 暴露索引文件数、命中/未命中、重建、实际读行/读字节；不冒充 fallback I/O 或 heap。
- 高扇出（Node 22.23.4/macOS arm64，9 热样本，合成夹具）：exact 负对照不变——换并列排序仍把 `awaiting_report` 变 `done`（`parent-00000` 被丢）；截断候选旧读/排序索引/增量边界中位 ~734/~229/~2.55 ms。增量臂只覆盖当前 Thread 截断状态，完整、历史、Root 合并、重建与写放大仍未验收，因此**不接产品**。
- 测试减量：计划中拟删的 `store-journal-index.test.ts` 重复断言经核对并非重复（查找前/查找后各一条，后者守「不能建索引的查找不留空条目」），保留并记录。本轮无 schema、协议、TLS、授权或权威变化；C/D 门禁不变。

### Round 83 实施结果：路线 B 存储换轨第一刀

- **路线切换（用户 2026-12-06 拍板）**：v2 跑六轮后规模反而增长（产品 41,570→42,384 行，测试 34,856→36,488 行），因为增量都是"让扫描变便宜"。改为**存储换轨优先**：先把"日志当查询库"这件事解决，再谈拆包。总纲 [v3](../superpowers/specs/2026-12-06-cafe-architecture-master-plan-v3-design.md)、[计划](../superpowers/plans/2026-12-06-cafe-store-track-round83.md)。JSONL 权威、协议、授权、关闭选择不变；本轮仅是 P0。
- **决定性证据**：journal 索引的 8 MiB 上限意味着 100,000 事件（21 MB）的 Thread 精确点查 **103 ms**（扫描回退），索引整块失效。这不是理论风险。
- **S1/S2 具名事实端口**：`OrderFacts` 覆盖 `daemon.ts` 全部 18 处 `findLastEvent`（53 处 journal 读中的这一形状），收敛为 creation / replacementOf / finalReply / resultMarkers / close / delivery / deliveryEvidence / clarificationAnswer / clarificationQuestion / reportExists / overridden / childClosed。扫描与投影两个实现跑同一张 44 例行为表。发现并修正一处既有偏差（operator report 去重不检查 agentId）。
- **S3 派生投影**：四张派生表在 `appendEvent` 后同步折叠，纯函数与重建共用；每行带字节偏移。失效判据为 `dev:ino:size:mtime:ctime` 签名（不是 size）。折叠失败不改写 append 结果，只丢该 Thread 的投影行。prune 同事务删行；缺文件的重建删除而非复活。重开 Store 直接作答，无需重建。
- **实测（局部读臂，不是 p99）**：早期事实精确读 1k/10k/100k 事件为扫描 2.20/21.9/195.9 ms vs 投影 0.23/0.25/0.25 ms（768× 于 100k，且投影持平）。写入侧 assignment 冲突检查改唯一键，生产路径 0.62/0.50/0.27 ms。
- **评审**：三处硬伤已修——第二写者（`journal-witness`）、尺寸判据、C/D 事务过度声明；读点计数由 106 更正为 53、形状由 22 更正为 18。**前置门**：C/D 把 `order.created` 接入 witness 写路径前，必须先把折叠并入，否则投影静默过期。
- **保留**：`journal-index`、`confirmAssignmentAppend`、`pending_events`、`noLock` 到 P2；S6–S9 未做。

### Round 87 实施结果：Phase 3（OrderCore）

- 用户改序：先 Phase 3 再收尾 Phase 2（评审论证 `reduce` 与复制正交、减量最大）。
- `domain/order-core.ts`：`reduceOrder(state, input, ctx)` 成为投递状态的唯一实现；实时 `track`/`targetFailed`/`finishGrace`/`finishOnDeadline`/`maybeClose` 与重放的 per-target 循环全部删除，改为一处 fold。
- 控制臂：从改前实现录制的 11 个恢复答案（`tests/order-recovery-answers.test.ts`），三处旧恢复语义差异显式声明；fixture 不重录。
- 实测账本：产品 +362、测试 +305、`daemon.ts` −65。本片是净增，买的是单一实现与可重放等价；减量仍待 P2.3/Phase 4。
- 验证：293 文件 / 1,832 通过 / 2 跳过；typecheck、routing 67/67、Web build、authority-drill 11/11。

### Round 86 实施结果：Phase 2 起步（写路径 O(1) + 复制位置）

- [v5 总纲与评审记录](../superpowers/specs/2026-12-07-cafe-architecture-master-plan-v5-design.md)、[执行记录](../superpowers/plans/2026-12-07-round-86-execution.md)、[P2.2 计划](../superpowers/plans/2026-12-07-p22-cursor-replication.md)。用户 2026-12-07 拍板：先 Phase 2 再 Phase 3。
- **三个实测缺陷**（不是设计推测）：①`readJournalFile` 的页预算按 `next - from` 计，而 `next` 只在消费整行时前进——一个 64 KiB 块消费零字节，循环到 EOF，**2 MiB 有界导入从未生效**。②`importFile` 只读一页就把整文件签名记成「已导入」，修好①后会静默截断长 Thread；现在签名只在 EOF 写，导入调用循环到完成。③`exportEvents` 每次 append 全文件 SHA-256。④导入每行一次 `MAX(origin_seq)`。
- **读数（单 Thread）**：append 1k→9k 事件 0.54→3.72 ms（线性）→ **0.29→0.28 ms（平坦）**；12,000 行首次导入 17.8 s → **0.26 s**。门禁为确定性计数（导入器/哈希读取字节 = 0），非计时比值。
- **P2.1 复制位置**：`events.origin_host/origin_seq`、`UNIQUE(thread_id, origin_host, origin_seq)`、`replication_cursor`。pair 由发出 Host 分配并写回 envelope 随 fan-out 传播，接收方不重编号；位置冲突抛错，去重仍按 `event_id`。
- **评审 4 CRITICAL 已处理**：索引缺 `thread_id`（实现时真踩中）、中继重编号、页预算、游标三缺口。**P2.2 未实施**：新 origin 发现、在线实时触发、child→Root 方向必须先写进实现，否则删掉时间窗补齐会静默漏事件。

### Round 85 实施结果：单一权威（v4 Phase 1）

- [v4 总纲与评审记录](../superpowers/specs/2026-12-07-cafe-architecture-master-plan-v4-design.md)、[实施计划](../superpowers/plans/2026-12-07-cafe-single-authority.md)。用户 2026-12-07 拍板方向 A（单权威 + 单内核），并明确 **JSONL 最终定位为导出、允许滞后**。
- **论点换轨。** v2/v3 九轮的增量都是"把臂做快"，v4 的论点是"删臂"。同一条事实原有四个所有者（JSONL 扫描、`journal-index`、`order_facts` 投影、`events` 表）+ 每读点回退扫描；Phase 1 合成一个。
- **写路径。** `appendEvent` 的 `BEGIN IMMEDIATE` 事务是提交点（冲突检查 + 事件行 + `event_assignments` 子表 + 导出水位），提交后把 `seq > export_seq` 的行走 `appendFileSync` 追加到 JSONL。导出失败只记日志、不抛错、不推进水位。`reconcileEventsTail`、降级回 `jsonl`、`store.authority` 开关随之删除。
- **读路径。** 全部 SQL；`scanBackward`、`JournalIndex`、`rebuildOrderProjection`、`readEventsFromOffset`/`readAtOffsets`/`journalSize` 删除。`readEventsSince` 保留"最后一条 `at < since` 之后的后缀"语义（写成 `at >= since` 会在时钟偏移下丢事件）。Order 读全部补 `thread_id` 作用域。
- **`final_answer` 列。** `orderReplyView(...)?.final === true` 的索引化形态（`order.final-accepted` 恒真、`order.replied` 排除 `auditOnly`/`awaitingOwner`、`order.overridden` 看 `final`）。没有它，`LIMIT 64` 之类的有界走查会丢掉更早的 final。
- **按需导入。** `ensureImported` 每次访问比对文件签名，变了就分页导入（每访问 2 MiB 整行边界），只在已导入前缀哈希未变时续读；外部追加、恢复备份、断尾都是"又一次导入"。没有迁移窗口，`scripts/migrate-events.ts` 降为运维预热工具。
- **保留 staging。** `pending_events`/`replayAssignmentEvents` 承接跨 Host 因果乱序，本地事务替代不了；退役条件是 Phase 2 游标复制。
- **控制臂。** `tests/journal-answers.test.ts` + `tests/fixtures/journal-answers.json`：从改前实现录制 8 个对抗性 journal（plain、replacement、`at:0`、50 心跳、畸形行、断尾、多 close、歧义 assignment）的全部读答案。它抓到过两处真实错误：分页的心跳默认值写反、`readEventsSince` 的边界。
- **实测减量。** 产品 43,493 → 42,625（−868）；测试 37,059 → 35,767 / 294 → 289 文件（−1,292）；`store.ts` 2,503 → 2,226；`daemon.ts` 8,997 → 9,008。**比初稿估值小 3 倍**：初稿把"后续 Phase 可能删的"算进了本轮。
- **验证。** 290 文件 / 1,784 通过 / 2 跳过；`typecheck` 干净；`routing:eval` 67/67；Web 构建通过；`authority-drill.ts` 11/11（提交、导出、外部追加、删文件后仍可读、prune 不留水位）。
- **生产。** 用户事先同意后重启本机 Root；切换前备份到 `~/.cafe-backup-2026-12-07/`。健康页按需导入、零冲突、零滞后；真实历史单读出完整内容。新代码没有"回退到 jsonl 权威"的开关。

### Round 84 实施结果：P2 事件权威（SQLite）+ 有界启动

- [设计](../superpowers/specs/2026-12-07-cafe-p2-authority-design.md)（含一轮独立评审的 3 CRITICAL / 6 IMPORTANT 修订记录）、[计划](../superpowers/plans/2026-12-07-cafe-p2-authority.md)、[隔离演练](../superpowers/plans/2026-12-07-p2-drill.md)。用户 2026-12-07 拍板：**单租户产品化、预留多租户接缝；先冲 P2 权威切换**。
- **核心决定（评审后收窄）**：JSONL 保持**同步双写**，SQLite 接管**读权威**。上一稿想让 JSONL 变成可滞后的异步导出，评审证明这会让 `journalSize` 的字节偏移消费者（replacement、follow-up）和 `ProjectionOrderFacts` 的文件签名判据出错；改为同步双写后，导出不可能滞后，这两个消费者无需改动。
- **T1 `events` 表 + 权威开关**：新增 `events(event_id, thread_id, order_id, seq, at, host, json, …)` 与 `thread_journal.authority`（默认 `jsonl`）。`authority='sqlite'` 时 `appendEvent` 先写文件（不变），再一个事务写事件行；事务失败**降级回 `jsonl` 而不抛错**，保持"journal 是权威"。`reconcileEventsTail` 在文件写与提交之间崩溃后按 `event_id` 补齐。`deleteThreads` 同事务删 `events`。
- **T2 读路径**：所有基于谓词的读都建在 `scanBackward` 上，在 sqlite 线程只让这一处反转遍历 `events` 行，谓词一行不改；`readOrderEvents` 复用同一扫描保持"从最后一条 creation 起"的窗口规则；`findEventById` 走主键。一张等价表把同一事件流跑两臂（`jsonl` vs `sqlite`），断言 paging（心跳隐藏/`hasMore`/before 游标）、SSE `found:false`、结果标记、replacement 合成关闭、since/matching、畸形行跳过逐项深等。
- **T3 有界启动**：`threadsNeedingIndex` 去掉"该 Thread 没有任何 `search_indexed` 行"这一条件——旧查询会让全是心跳/ack 的 Thread 每次启动被重扫。`recover()` **逻辑不变**，只因 `readOrderEvents` 现在读 `events`，成本从"按 Thread 字节"变成"按该 Order 事件数"。
- **T4 退役**：删 `commitPendingEvents`（产品无调用方，只有测试；真实入站走 `stagePendingEvent` + `replayAssignmentEvents`，由 intake recovery 覆盖）。`noLock` 已无引用。
- **T5 迁移**：`events-migration.ts` 严格解析（中段畸形/断尾/重复 ID 不同 json/缺 creation 都阻断该 Thread 并报 `line:byte`，留在 `jsonl`，不静默截断），成功者一个事务导入并切 `authority='sqlite'`，可重入。`scripts/migrate-events.ts` 取写者租约、无 `--home` 拒绝运行。
- **T6 指标与演练**：`/api/health.metrics.eventsAuthority` 暴露 jsonl/sqlite 线程数、谓词扫描计数、迁移记录。`scripts/p2-drill.ts` 在 scratch home 跑 create→assign→deliver→ack→reply→close，**10/10 通过**（含崩溃窗口 reconcile 与幂等重跑）。
- **未做（需单独确认）**：生产 `~/.cafe` 的迁移与权威切换；跨 Host 中继在 sqlite 权威下的复测；异步导出阶段（那时才需 seq 游标与 `ProjectionOrderFacts` 的 live 判据改写）。C/D 真实入口未接线。

## 证据边界

代码检查确认上述扫描和基准 ID 复用；本机临时 home 的小样本测到了 1.6 MB Thread 的 assignment 约 4.6 ms/次、最近 12 条约 0.4 ms（不同夹具）。它们不是冷盘、p99 或生产容量指标。Round 65 故障注入只证明合成 WAL 事务的进程中断边界。真正旧数据迁移、跨 Host 同级基准、断电及新权威端到端性能仍待验证。

### 合并树复测

在合并树上串行复跑三个现有临时库脚本。Node 24.22.3 / macOS arm64 下，`perf-query-recovery.ts` 的 9 次热读中，100 → 10,000 条事件让 assignment 命中中位数从 0.188 ms 涨至 11.96 ms，缺失从 0.165 ms 涨至 11.84 ms。其 200 父项列表中位数为 308 ms。长历史增长在命中和缺失上均可复现，绝对值随环境变化。

`perf-task-fanout-exact.ts` 复现改并列选择会把 exact 状态从 `awaiting_report` 改成 `done`。`perf-task-fanout.ts` 的 200 父项独立热读夹具中，旧读、排序索引与增量边界的中位数分别为 1,188、248 和 2.64 ms。增量臂仅覆盖当前 Thread 的截断状态。完整、历史精确、HTTP、冷读、同耐久写入及恢复仍缺对照，峰值内存与生产容量仍待量测。

### Round 77：将传输与请求恢复的承诺分开

- **B** 已有普通创建帧和相邻旧帧的隔离证据。读取随相关帧字节增长，与无关前缀无关。代价并非零：准备需要定位并摘要前驱，追加端还需序列化输入和重验。这套路径随旧 JSONL 写权威一起退场，不复制进 SQLite 候选。
- **C** 的三条 Host 链路（TLS／plaintext）均有精确缺口基线。现有 Root 的实时目标不足以证明历史发送授权；从已提交 assignment 固定精确收件人，再分别验证上游确认和下游义务。兼容路径必须受能力及写前容量控制，不能当作通用队列替换。
- **D** 分成可独立交付的身份范围及已知原单的客户端恢复，与仍待验证的持久请求裁决。对已有原 ID 的追读失败应保留待追，不发第二单。对未知原 ID 的过期／缺失需不创建的重试接口或等价能力门；旧客户端的同键 POST 不能把缺证据变成新单。现有 SSE 缺页的精确结果仍交给查询切片，不把部分回复当完整。
- 本轮未接真实创建／续单见证；后续 [C](../superpowers/specs/2026-12-05-k1b-host-reconciliation-design.md) 和 [D](../superpowers/specs/2026-12-05-k1b-durable-request-retry-design.md) 过门后，才继续真实接线。如实记录局部故障与资源数据，无生产 p99、减半或百倍的新增声明。

### Round 68 已验证增量

- 路由候选使用同一个 Host 条件；已同步澄清在 Root 离线时可通过既有直连投递。真实 TLS 三例覆盖送达、首次派单写入失败后的原 ID 重试、缓存地址失效；创建澄清的能力来自活动已认证 Root 快照，不能从地址推导。owner/recipient 的 ACK 与 reply 证据仍分开。
- 真实 JSONL Order 基线区分接收行、ACK、持久领取与实际执行，覆盖同 home 重启、旧 ID、follow-up、取消和越权。追加前失败与追加后投影失败分别观察；`publishRecordedEvent` 只将既有发布/跟踪顺序显式化，不提供候选原子性。#321 Task 1 的完整提交/恢复接缝仍未验收。
- `node scripts/perf-lists.ts 200,2000 --http` 走实际回环 HTTP，保留边界断言。Node 24.22.3 / macOS arm64、9 个热读样本，200/2000 库存快照中位数 27.46/32.02 ms，频道 3.61/19.41 ms；不是冷盘、p99、真实历史或上线提速。默认本地臂仍是元数据夹具。后续修正了 HTTP 字节测量口径。

### Round 69 查询和恢复进展

- [独立审查后的查询与恢复设计](../superpowers/specs/2026-12-05-query-recovery-design.md)先收缩兼容查询成本。列表在 Root 请求之后分批读取本地最新 Order ID，复用原子项选择语句，省去子项展示计算。Thread 与 exact Order 的选择、每父上限、并列排序、partial、原有权限及 Root 合并不变。此增量不加新表、索引或启动迁移。
- 修正后的基准绑定 IPv4 回环，严格检查参数，`httpSnapshot.bytes` 和 `httpChannels.bytes` 计完整 UTF-8 JSON 正文字节（不含 HTTP 头或传输帧）。同夹具的 200 项投影，热样本 SQL prepare 从 400 降到 7（不代表 SQLite 执行次数或工作量降相同比例）。200/2,000 个存量 Thread 的 HTTP 快照正文分别为 226,209/227,405 字节，前后不变。频道统计仍随历史增长；未改聚合算法。
- `node scripts/perf-query-recovery.ts` 增加长 Thread 早期 assignment 命中/缺失、单个高扇出父项与其他父项共页和实际监听/健康/首个假运行时 Order。单机热样本中 100→10,000 条约 0.18→12.56 ms（命中）；无索引改动。200 父项、一万余子项的单对照中位数约 585→261 ms，环境波动明显，优化后仍有数百毫秒的同步处理。本脚本不证明单请求峰值内存、接单门、崩溃安全或生产尾延迟。另在内存 SQLite 验证 Thread 子列表的现有索引需要对并列键做临时排序，完整 `(parent_thread_id, created_at DESC, thread_id DESC)` 索引可消除该排序计划；未测写放大/建索引成本，未部署该索引。

### Round 70 截断分支与新单入口

- [独立审查后的设计](../superpowers/specs/2026-12-06-task-facts-and-readiness-design.md)限定了两件交付。旧窄事实表候选改变了历史 exact Order 在并列时间戳下的选择边界，且超预算时会回退到旧扫描；不进产品。
- `node scripts/perf-task-fanout.ts` 按原窗口保留当前 Thread 的截断状态：维护第 10,000 个键，对窗口内符合资格的 open 子项做索引存在查询。四个并列高扇出父项各有 10,001 行，另有 196 个普通父项。Node 24.22.3/macOS arm64 的 9 个热样本中，旧读、完整排序索引、增量边界中位数约为 **630.5 / 190.2 / 2.49 ms**。边界、状态、插入/删除和澄清资格与原实现对账，并证实错误边界会失败。没有合入产品表或索引；未测生产尾延迟、单请求峰值 RSS、混合读写、重建/回滚和历史 exact Order。
- managed startup 的 `/api/health.orderRecovery` 区分旧本地恢复流程进行中与返回。HTTP/已注册 WS 新单经同一入口拒绝 `not_ready`，不会消费身份或幂等键；恢复成功后可原样重试。注入恢复错误后可在同 Home 同端口重新启动。该门不拦入站/重连/恢复投递；不承诺搜索、参与者、结果投影追平，也不弥补 JSONL 追加与 metadata 提交之间的不一致。未引入自动客户端重试。
- 下一道查询门禁按工作量而非 SQL 语句数判断：未完成或过期的摘要不能触发无界同步回退；分别验证完整视图、截断视图、精确历史、回填中断和 Root 合并。对同一持久等级测读写混合成本、额外磁盘页及删改父项时的写放大，再决定生产结构。

### Round 74 接单恢复证据与独立收敛

- [旧路径恢复基线](../superpowers/specs/2026-12-05-k1b-recovery-baseline-design.md)证实：完整首单无投影行、续单投影仍指向已关闭前轮时，真实入口在重启后不会找回新单；无 LF 的可解析尾行被旧反向读接受，同一旧读法引发的追加还会补全行界。该基线只复现问题，不修复权威路径。
- [隔离重启取证](../superpowers/specs/2026-12-05-k1b-restart-witness-design.md)由不同子进程见证写前持久记录、原字节及精确 ID、两处再次修复中断和作用域阻断。该试验只有合成行、测试专用 DB 与相邻尾部锚点；假定独占写者和稳定路径，不核验所有历史前缀，不证明实际接单、附件、owner KV、真实 receipt/claim 或整网重启。生产下一片先设计并验证对所有相关入口的就绪门，再单独接普通创建/续单、替换，之后才进 K1c。
- [分帧](../superpowers/specs/2026-12-05-sse-framing-consolidation-design.md)只共享 LF/UTF-8 解码和字段解析；各自停机、续连和错误合同不变。[结果取证](../superpowers/specs/2026-12-05-exact-result-evidence-design.md)在同 journal、同精确 Order 的 authorized Agent/Observer 调用中把 `readOrderEvents` 从两次减到一次，不估算延迟倍数，且仍不有界。
- [慢读者](../superpowers/specs/2026-12-05-sse-slow-reader-proof-design.md)现场基线用回环暂停 `/api/events`，6 MiB 合成载荷观察到 `write(false)` 后继续排队。此处量 Node writable 队列，不是内核、RSS 或用户恢复的验收。`node scripts/perf-task-fanout-exact.ts` 在 10,002 个同时间戳子项及一个稀疏父项上验证两个原选择窗口；强行用新 tie-breaker 将 exact 状态由 `awaiting_report` 改成 `done`，不得作为优化合入。完整/截断/历史增量候选的修改与写放大尚未验证。
- Supervisor 盘点：中断提交恢复会先尝试启动目标，普通 restore 随后可能再传入已运行成员。后一次不重启已有 worker，但 `startTeam()` 在 no-op 前仍校验 launch hash、注册差异、写权限与路径归属，并更新 worker 的 roster 元信息。不要直接用“已运行”跳过。先用隔离测试量同 roster 的检查/启动次数，再证明逐成员故障隔离及这些校验的替代 path；本轮无运行时产品改动或 idle CPU 结论。

### Round 73 替换准备与恢复顺序

- [K1b 独立审查](../superpowers/specs/2026-12-05-order-intake-commit-design.md)把普通创建/续单与替换分开：前者先可见再路由，后者保留旧轮到 replacement append。此次只交付替换的只读准备和提交前重验：预检失败或事实变化时不占用上传、不写新单私有数据；稳定目标沿用原日志、旧轮精确关单及投递语义。无新 schema、协议、追加顺序、跨重启或性能验收。
- 隔离工作树复跑 `node scripts/perf-query-recovery.ts`（Node 24.22.3/macOS arm64、每读臂 9 个热样本）：100→10,000 事件，assignment 命中中位数 0.164→11.53 ms，缺失 0.163→11.66 ms；200 父项高扇出为 186.73 ms。该路径没有索引改动；只是再确认历史增长成本，不能把轮间波动算作提速，也不当作冷盘、p99 或生产验收。另复跑 `node scripts/perf-task-fanout.ts`：相同截断状态夹具的旧读 / 排序索引 / 增量边界中位数为 669.09 / 193.26 / 2.43 ms，约 275× 只成立于临时库的热截断臂。它没有覆盖完整视图、精确历史、HTTP、峰值 RSS、同耐久写成本和恢复，不合入生产投影。
- 不先改普通创建的追加顺序：恢复按开放投影枚举，可能漏掉无行首单或已关前轮后的续单。下一片先验证有界尝试定位、重启核对及 scope 就绪，再改实际提交；替换另需为未知结果保护旧轮投递权、分离发布与依赖重放，避免丢掉已暂存拒绝。[K1c 边界](../superpowers/specs/2026-12-05-order-terminal-commit-design.md)区分取消意图、关闭、外部恢复证据和逐子单级联，不进入实现。

### Round 72 退场条件、工作量基线和 K1a

- [K1a](../superpowers/specs/2026-12-05-owner-assignment-commit-design.md)把普通 owner assignment 的准备、无正文预检、提交重验与消费拆开。只在确认已追加后安装凭证，并先走发布与待依赖重放，再检查同目标仍 pending 才投递。完整追加异常按原 event ID 去重并复用 assignment；不确定尾部暂不生成新 ID，保险限当前 tracking。旧更新和私有数据与日志仍不原子。新重验是主键单行标量检查，旧 append 预检查仍扫历史。创建、替换、关单、候选事务和全局投递就绪另做。
- 用隔离工作树重新运行 `node scripts/perf-query-recovery.ts`，Node 24.22.3 / macOS arm64，每个读臂 9 个热样本。100→10,000 事件，旧 assignment 点查命中中位数 0.163→12.40 ms，缺失 0.143→11.98 ms，journal 23,010→2,309,010 字节。200 父项高扇出列表中位数 191.28 ms。这里确认的是基线及历史增长的成本；不是候选对比、冷盘、p99 或产品提速，进程峰值 RSS 含全部夹具。

### Round 71 选 A，先收窄关闭证据

- [审查修订版](../superpowers/specs/2026-12-05-cafe-kernel-consolidation-design.md)纳入切权威、导入和单写者隔离门禁。当前 Thread、历史回答与重启协调不能强行合并为单个 replay reducer；命令变更集与提交重验是状态收敛的前置工作。
- [K0](../superpowers/plans/2026-12-05-cafe-kernel-consolidation.md)集中精确关闭读取与 SSE 的 replacement 视图。旧数据选择和合成 ID 不变，仍走 JSONL 尾扫；没有写入、索引、启动或用户接口变更。真实 SSE 测试覆盖已打开连接和重放；没有新真实性能或生产就绪结论。
