# Cafe 架构演进总纲 v19

关联 #319，接续 [v18](2026-12-10-cafe-architecture-master-plan-v18-design.md)。2026-12-10，Round 105。用户选定以机制收敛为主，先完成已有切片，边界稳定后再局部拆分。优先级依次是性能、技术债、算法、可维护性、代码量。代码减半和局部性能 100× 是探索目标。既有功能和生产数据语义是验收基线。

## 方案与现状

| 路线 | 取舍 |
| --- | --- |
| 只做 v18 收尾 | 查询边界和测试能改善，跨入口的重复业务规则仍可能漂移。 |
| 按机制收敛，先做小切片（选定） | 用原入口和行为测试找出共同规则。每个切片能独立验收和回退，只有证据指向成本时才改算法、存储或传输。 |
| 按目录整体拆 daemon | 在 `metaOf`、投递、事件提交仍互相调用时，会把耦合搬到更大的依赖接口上，难以单独验证。 |

实际运行以 TypeScript 单 daemon、SQLite WAL 权威存储和 Root 星型为基础。协议 7 的在线 Root 链路负责日志复制与引用式 relay，Root 离线时的直连仍要携带完整证明。`pending_events` 处理事件依赖，`pending_relays` 处理投递所缺的创建/指派证据，`log/prior` 负责补 Thread 历史，指派 witness 分辨提交前后出错。这些机制已经各有独立语义。起初列出的逐事件复制和 `threadBackfill` 已在 v16 退场。实时 `orderInput` 与 `recover` 共用 `domain/order-core.ts`，`updateMeta` 更新的是 Thread 读模型。CLI、MCP、Connector 共用 `followOrder`，Web 订阅和 pi/omp 的状态与唤醒各有不同入口。

## 第一批切片

1. **Thread 视图服务。** 放在既有 `services/` 边界。迁移 `threadView`、本地子任务视图、批量任务投影和 `thread` 详情读取。`ViewDeps` 只接受 `liveActivity(threadId)`、`clarificationState(meta)`、`mirrorOf(meta)`、`fullLatestReply(meta)`、`cachedMeta(threadId)`、`metaOf(threadId)`、`isFrontDoorOrder(meta)`、`rootTaskStatuses(parents)`，以及读取当前 Order id、子 Thread 行、事件页和首问的窄能力。装配留在 Daemon，同名入口及 clip 参数继续供现有调用者使用。`snapshot` 的公开形状、RPC 接收方授权、`catchUpReports` 的写入及 peer 身份、`readOrderResult` 的精确 Order 和文件绑定留在原边界。保持 list/live/detail/full 的预览规则、`mirrorOf` 的惰性清理、child 查询上限和游标、Root 超时的本地兜底、等待 RPC 后重读当前 turn、`childrenPartial` 和报告优先级。借用现有架构依赖测试约束 service 导入。
2. **relay 接收。** 用 link 角色表达共同检查，逐项保留现有规则与错误。Root 收 child 必须验证认证发送方、创建事件 Host 和 Order 的来源，child 收 Root 检查目标是本机而不要求 Root 是 Order 属主，直连同时校验目标与已有的发送方条件。两种帧在同一角色共享谓词，重放与即时路径还需按 `sender_host_id`、当前连接与离线恢复等条件单独评估。保持组提交门与日志帧顺序、兜底、状态码及暂存的终止条件。用 `relay-ref`、`pending-relays`、`causal-reorder`、`clarification-direct` 和 `direct-links` 覆盖。
3. **有界 Root 查询与 HTTP 路由。** 先将相同的 Root 查询调用约束收进窄接口，保留查询的不同超时、失败后的 partial、查询后重读。含本地写入的报告补齐单独保留 peer 与 try/catch 的原范围。HTTP 先选同类 JSON 请求做最小迁移。传输层授权、operator 检查、先后顺序、方法匹配、body 上限、字段缺省与错误响应需要逐条一致。SSE、附件、TLS enrollment、需要混合凭据的请求各保留现有入口。
4. **夹具与用例。** 优先把参与同一契约的测试靠近，并按功能拆 pi-extension 大文件，共用 FakePi 和清理夹具。只有当输入、配置、实际入口、断言和故障模式都等价时，才删除重复用例。测试等待观察到的事件或可查询状态，验证超时本身的用例继续测真正的超时。保留 stress runner 的目标文件选择和 vitest 的 process 分组。

## 独立评审处置

- A 是读侧服务、relay 即时接收、HTTP JSON 及夹具的小切片。B 用这些切片确认业务规则的所有者，再推进真正重复的机制。C 只在服务已有窄依赖且生产入口可以独立验收时做局部拆分。
- `thread()` 同步返回原始元数据和事件页。`localChildren` 的元数据以缓存优先，`localTaskChildren` 以 SQLite 生命周期为准并取较新的活动时间，批量投影用未渲染的子行。`projectTaskMeta`、`childView` 与报告补齐仍由 Daemon 编排。批量投影的 Root 适配保留 3000 ms、本地兜底和按 Thread/Order 关联。
- 允许 relay-ref 先于日志帧，只有证据已提交才进入投递。先只收敛即时路径的共用谓词，直连、Root 接收 child、child 接收 Root 分别保留检查条件。持久重放的身份、目标和权限来源需要自己的不变量与测试，暂不合并。两个待处理表继续独立。
- 升级包实测确认旧构建 `9531295` 为协议 6/schema 8，基线构建为协议 7/schema 12。两者在隔离构建中赋不同版本。真实 CLI 注册 `protocol-version`，旧 updater 和测试替身使用了 `--protocol-version`。本轮先统一实际命令并用真实包验收。运行中的 home 与目标 home 必须匹配，备份需在 daemon 停机后。演练核对 PID、homeId 与停止状态，清除继承的目标地址，使用独立端口。成功后回退目标、失败回退状态、服务重启竞态和备份覆盖是发布级升级工作的独立切片，评审发现的条件不能用模拟结果代替。真实旧 home 的迁移用已停止的 schema 8 库，另一条同协议演练验证 drain 和版本切换。

## 第二批机制收敛和性能

- **事件及恢复。** 表格化现有事实与写者，聚焦 route/assignment/ack/claim/close 对应的持久权限，以及一次 append、一次提交后的可见性。只归并能被同一事实证明等价的逻辑。跨回调提交合并、Thread 行纵拆、读 worker 仅在新证据推翻历史实测时重开。持久等级与 crash/replay 语义纳入基准对照。
- **运行时等待。** 先核对 CLI、MCP 的 `awaitingReport`、工作完成后报告窗口、调用方总时限与停止是否 cancel，优先提取纯规则和共用的结果读取合同。Pi/OMP 的唤醒和 Web 的持续订阅各接原入口。形成稳定接口后，后续 runtime 无须重新实现协议证据判定。
- **待重放的生产可见性。** 在 `/api/metrics.ops` 增加 relay backlog 的当前行数与最早暂存时间，放在已有按需聚合旁。履历和告警使用运行期计数与瞬时值各自的语义，日常 drain 后积压应回零。已有 `pending_relay` 容量和过期机制保留。当前暂存写入覆盖 staged_at，指标定义成现有行最后一次暂存时间中的最早值。收敛是否异常由有积压的持续时间、拒绝与过期证据判断。
- **测量。** 同机固定 Node、负载档、SQLite 持久级，先跑 `perf-p99 --profile` 和 pages breakdown。用户要求专项复测排在重构后。增加负载时分别看提交、收件、runtime、订阅可见的 p50/p95/p99，纳入单 Host、三 Host、长短历史、冷暖缓存、广播、断线补齐及长跑场景。记录 RSS/heap、CPU、吞吐、复制/relay 帧与字节、积压、写页和事件循环延迟。生产容量结论需有可重复样本和现场数据。放大历史后如出现扫全量趋势，优先索引/游标/增量聚合，再看序列化和缓冲区。用同负载样本报告收益和代价，遇到新增协议/schema 需求就独立评审。

## 后续容量工作的优先顺序

| 工作负载 | 下一项改动与进入条件 | 验收 |
| --- | --- | --- |
| Root 忙碌时的跨 Host 提交 | 先复测 `INSERT INTO events`、`INSERT INTO threads`、FTS、COMMIT 的 CPU 与写页贡献。若事件写入仍主导，按具体索引的实际读者和查询计划逐个取舍。若同步写的等待主导，先量每 Order 的持久事件数和 COMMIT 数，再评审提交调度。 | 同样的 WAL 持久等级、重放和 receipt 语义；确定性写页与 COMMIT/Order，加进程退出、失败重试、发布顺序。 |
| 广播、重连与慢链路 | `PendingRelays.stage` 每目标做一次 `COUNT(*)` 和主键查询，积压大时优先量排队数量与 staging CPU 的曲线。若计数主导，候选是由写者维护可重建的有界计数，随插入/删除/过期更新，遇事务回滚失效、重启从表重算。 | 空表、接近 20,000、并发重发、重启、异常回退，容量和过去 7 天等待行为一致。记录每 Host 的帧、字节、积压年龄和恢复速率。 |
| 大历史、连续 Web 会话与多个订阅 | 继续用按索引定位的游标页，检查投影、剪裁以及慢客户端背压；只在相同参数可复用且失效事件明确时共享读结果。 | 2,000/10,000/更大历史，至少几十订阅者，长跑 RSS、heap 与队列有界；验证旧 Order、同毫秒游标、重连和慢读者。 |
| 多个缺报告的等待端 | 先枚举 CLI、MCP、Pi 和 Web 的报告来源与截止条件，再提炼共同决策。若轮询成为实际读峰值，可以用按 Order 定位的现有事件唤醒并用精确结果查询补断线，明确首读/订阅竞态。 | 对照等待者总数和真实查询次数，验证同一 Thread 新开一轮、取消、报告先后、断线补查与 caller deadline。 |

本轮真实升级演练后追加了上一健康托管版本记录。旧版 `lastGood` 的含义仍是最近通过健康检查的版本，`previousGood` 用于显式手动回退，旧记录可从最近成功 apply 的已存在版本目录恢复。自动反向迁移仍需要独立设计，尤其是已经接收新写入之后的数据保全。

### 首次 profiler 对照

固定三 Host、50 个 WebSocket 订阅者、10,000 条历史、480 单，两组零失败。基线与候选的 `orderRoundTripMs.p99` 为 691.33/229.71 ms，RSS 421/426 MiB，快照各只有 9 次。SQLite COMMIT 的包容样本时间为约 4.70/0.53 s，而本轮没有修改 COMMIT 实现。不能根据这组采样归因或定生产 p99；交错复测与确定性写页才用于判断是否有结构性回归。

## 现场与发布验收

- 本轮沿用协议 7 和 schema 12。用隔离 `CAFE_HOME` 的三 daemon 测 Root 中转、证据倒序后收敛、Root 离线直连及重连。真实远端常态连接、TLS、慢链路与跨机硬件靠现场数据补足。未发现已授权可连接的远端时，本机演练照常完成。
- 核对 npm 包真实 schema 后选取历史 v8 构建。协议 6→7 的 `cafe update apply` 预期拒绝，之后用两个真实构建在隔离目录验证升级流程、备份及迁移。同协议路径可以用协议 7 CLI 和当前包对已停止的 v8 home 做迁移演练，另以两个协议 7 构建验证失败恢复或 schema 检查。确认备份路径、sqlite 检查、原 Order 和历史正文可读。真实旧库用合成数据。默认 home 和系统自启动服务留给正常运行。
- 真实包演练通过，手动回退的三项代码评审已处置：用本地 SQLite schema 拒绝不兼容版本，重复 apply 不覆盖迁移前快照，旧履历跳过失败或同版本重装选出上一包。反向切换只有目标通过健康检查才报成功。自动失败回退、写者租约与服务管理器仍是下一批独立工作。
- 开发只跑关联测试，最终完整套件验证前后树的变化。复制持久行为加 stress 与确定性写页，发布包和升级路径单独做真实冒烟。其它 issue 的复测续排。各切片提交前展示摘要，最终本地合并并按本轮授权推送；handoff 记结果及待人事项，不绑死文档提交后的 HEAD。
