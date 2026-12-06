# K1b D 真实入口接线与只读查询

本设计承接[持久请求裁决](2026-12-06-k1b-d-request-adjudication-design.md)，把已在[隔离见证测试](../../../tests/k1b-strict-witness.test.ts)证明的预约、追加与查询裁决接到真实普通创建入口，并新增一个只读查询面。路线 A 不变，JSONL 仍是提交证据。全部接线由 `requestLookupFixture` 门控：默认关闭时除初始化参数外不创建表、不写行、不改任何现有入口，行为与今天完全一致。本片不重放已撤回提交 `673a764` 的 journalTail 判定，也不宣称恰好一次执行。

## 普通创建的冻结预约

只门控落在**普通新建**：`idempotencyKey` 存在、调用者已解析为 principal、且请求没有 `threadId`、`escalate`、`replace` / `replaceOrderId`。跟进（带 `threadId`）、升级、替换、无键创建仍走原路径；跟进的下一切片只复用既有 Thread、不预留 Thread ID。指纹固定为 `sha256(canonicalJson([1, parsed, attachmentIds]))`：`parsed` 是 `CreateOrderParams.parse` 去掉 `attachments` 与 `idempotencyKey` 后的有效输入（默认值、正文、显式/省略等价），`attachmentIds` 保留原顺序与重复。POST 重试与查询必须用同一函数算同一值。**门控开启时该指纹同时取代进程内 Map 的 `canonicalJson(p)` 哈希**（`daemon.ts:3773`），使同进程重试与跨重启裁决用同一冲突判据；门控关闭时 Map 哈希不变。两种哈希对「省略 kind vs 显式默认值」的判定不同，混用会让同进程与重启后的冲突结论漂移。

预留的 Thread/Order ID 在 `createOrder` 判定门控后即冻结，作为可选参数传入 `createOrderInner`（`threadId = prior?.threadId ?? reserved.threadId ?? ulid()`、`orderId = reserved.orderId ?? ulid()`），不再第二次分配。envelope 的 eventId 在构造 `order.created` 时冻结：`localEnvelope`/`emitEvent` 增加可选 `eventId` 参数（仅本门控传入），使见证的帧与真正追加的字节是同一序列化结果。

门控下新增的普通创建不再直接 `emitEvent(order.created)`，而是显式拆成：`localEnvelope(order, {type:"order.created", order}, actor, reserved.eventId)` → `prepareCreationWitness` → 落行 → `recordEvent(env)`。行只在**首个 journal 字节之前**、且在 envelope 完整构造之后写入；新建 Thread 用确定性 stage 名（`.cafe-witness-<reservedOrderId>`）创建空的 staged 文件，重试时复用仍为空的同名 stage；既有文件则直接对原文件准备。随后一次性写入 `(principalKind, principalId, requestKey, fingerprint, reservedThreadId, reservedOrderId, witness, journalPath, createdAt, expiresAt, state = reserved)`。`journalPath` 由 `meta.file` 记录并限制在 `Home/sessions/` 内，创建前不再有次级 await。插入失败（容量）在首字节前拒绝。该门控下 `writeRecordedEvent` 对 `order.created` 的 `appendEvent` 改为 `appendWitnessedFrame(file, witness, Buffer.from(JSON.stringify(env)+"\n"))`，它是唯一写入者；见证未落行就绝不追加。只有 `inspectJournalWitness` 返回 `unwritten` 且指纹相符时才允许复用预留 ID；重试在新边界重算见证并更新该行。

## 提交后原响应、失败与重启（独立审查后修订）

**审查发现的核心矛盾**：B 的 `inspectOpen` 只接受 `baseLength` 或 `baseLength+frameLength` 两种文件尺寸；真实入口在 `order.created` 之后毫秒级就追加 `order.routed`/`order.failed`/`order.closed`。若行停留在 `reserved` 而 journal 已有后缀，见证判 `unknown`，最常见的 kill 窗口全部落空。修订：

- **`committed` 在追加边界同步推进**：`appendWitnessedFrame` 返回 `complete` 的同一同步窗口内把行推进为 `committed`，先于任何后续 journal 写与 await。由此 `reserved` 行按构造不可能面对后缀。
- **失败结算与重启结算只检查仍为 `reserved` 的行**；`committed`/`responded` 行信任行内事实（结构校验 ID 与 witness 一致），查询不重读 journal。「witness unknown → unresolved」只作用于 `reserved` 行。
- **投影缺口**：kill 落在追加完成与 `writeMeta` 之间时，journal 有帧而 SQLite 无 Thread 行，`recover()` 的 `openThreadsPage` 永远看不到它。`settleReservedRequests()` 对判成 `committed` 的行先做有界投影修复（把见证帧重放进 meta），再进 `recover()`；否则「committed 但执行计数永远 0」。
- **POST 重试语义**（门控下 durable 行是唯一裁决者，Map 让位）：`responded` → 原响应；`committed` → `order_committed` 错误（带原两 ID，指引读结果，不二次创建）；`unwritten` 且指纹相符 → 复用预留 ID 重试；`unknown`/`reserved` → `request_unresolved`；过期行允许同键新预约整行替换（与今天 Map 过期后新建一致），过期+指纹不同 → `conflict` 优先。
- **WS principal  durability**：Agent 重启后 agentId 会变，除非用 resumeProof 恢复；WS 验收腿必须用 `managedAgentResumeStore` 的 proof-backed resume，否则重试是 `not_found`+第二单。跨传输查询（HTTP 创建、WS 查询）按 principal kind 不同本来就是 `not_found`，写明by design。
- **附件与容量顺序**：`commitAttachments` 在边界前搬 blob；容量拒绝必须发生在附件提交之前，stage 名由请求键派生（`.cafe-witness-<requestKeyHash>`）而非每次新 reservedOrderId，重试复用同名空 stage，拒绝路径清理孤儿 stage。
- **启动顺序**：`settleReservedRequests()` 还必须先于 `repairInterruptedCancellations()`（`index.ts:328`，它会写 journal）。
- **容量退场**：未决行不按 TTL 淘汰，但 1000 条卡死会永久阻塞键控创建；提供 operator 可见的退场命令（列出+按 ID 显式退役），本片至少列出。门控关闭的 404 不带 `state` 字段（能力判别）；查询 handler 绕过通用 RpcError 映射直接发 200-unresolved 与带 state 的 404。attachmentIds-only 指纹假设 artifact id 每次上传不可变（现状如此），写明。

`appendWitnessedFrame` 返回 `complete` 后才把行推进为 `committed`。`createOrderInner` 返回后、对调用方发送前，把原响应 `{threadId, orderId, decision}`（精确两个 ID 与当时公开的 `RoutingDecision`）持久化为 `responded`；读取时须再次校验 ID 与 witness 一致、`RoutingDecision.safeParse` 通过，否则 `unresolved`，绝不从当前路由推算旧响应。

创建抛错时按行内 witness 调 `inspectJournalWitness` 结算：`unwritten` → 保持未写、允许同键同指纹重试复用；`complete` → `committed`（即使路由阶段抛错或取消）；`unknown` → `unresolved`。不使用 `journalTail`、整文件扫描或 `seen`。没有进入边界而失败时不插入行、也不留字节，调用方从未拿到 ID，可安全地按普通新请求重试。

重启时 `settleReservedRequests()` 在 `startServer`、`recover()`、`finishOrderRecovery()` 和 Root 连接之前同步执行：只读 witness 与 journal，把 `reserved` 行判成 `unwritten` / `committed`，或在原响应已存在时恢复 `responded`；不建投影、不发布、不派送、不投递，未决 scope 与 receipt/派送隔离。结算完成前查询不对外提供（HTTP 尚未监听，或返回 `unresolved`）。

## 只读查询面

HTTP 用 `GET /api/orders/request?key=…`，注册 WS 用 `order/lookup`，两者共用同一解析与结果。入口与创建一致：要求 loopback 或 Root-CA 验证的 TLS，且只接受一种凭据（`x-cafe-order-owner` 或 `x-cafe-connector-key`；WS 用已注册 Agent 或等效凭据）。门控关闭时 HTTP 返回 404、WS 不注册而由旧端返回 `unknown_method`。

身份解析**只读**：仅查 `getCallerPrincipal` 与已注册 Agent；绝不调用 `putCallerPrincipal`、不生成 `ulid`、不从摘要派生替代 ID。凭据有效但本机没有已存 principal 时返回 `not_found`。查询先核对 principal、request key 与指纹，之后才读 journal；指纹不同返回 `conflict`。

结果并集与 fixture 一致：`responded {response}`、`committed {threadId, orderId, eventId}`、`unwritten {threadId, orderId, eventId}`、`unresolved`、`not_found`、`conflict`。witness `unknown`、响应结构不合格、行过期（`now >= expiresAt`）均给 `unresolved`；witness `unwritten` 只报告经证实的未写与预留 ID；`complete` 且无响应给 `committed`。HTTP 映射：`not_found` 404（响应体始终带 `state:"not_found"`），`conflict` 409，其余 200。旧服务端的 404 没有该 `state`，客户端据此判为**能力缺失**，绝不解释为未写，也不自动重发 POST；WS 的 `unknown_method` 同理。

## 范围与预算

本片只接普通新建；跟进、升级、替换、无键入口、Connector/Discord 消费与跨 Host 重连都在后续切片。门控关闭时不建 `request_records` 表、不注册方法、不加路由。fixture 表预算：最多 1000 行；单行 witness/evidence ≤ 8 KiB、原响应 ≤ 64 KiB；终态保留至少 10 分钟（沿用幂等窗口），未决/未写行不按普通 TTL 淘汰；表满时只在首字节前拒绝新预约，既有键仍可查询。见证/查询的读字节上限复用 B 的有界缓冲。

## 验收（按断点拆分，独立审查后修订）

分三阶段交付，每阶段独立记账：

**Stage 1（夹具，先证核心选择）**：在 `k1b-strict-witness.test.ts` 加一个「见证帧之后已追加后缀」的 crash 臂，证明今天 inspect → unknown；然后实现同步 committed-at-boundary + reserved-only 检查 + 已结算行信任，证明 (i) reserved 行按构造无后缀，(ii) kill 在 `order.routed` 之后 → 查询 `committed`。

**Stage 2（真实 POST，门控开）**：三个断点各自期望——kill-after-responded → 原 decision；kill-after-created-before-responded → `committed {threadId, orderId, eventId}`（**无 decision**，响应尚未持久化）；预约后未写 → `unwritten` 可复用。另加 append-before-writeMeta 的 kill 证明投影修复后投递/执行计数 1。Map/durable 优先级与过期替换各有用例。

**Stage 3（读面）**：GET 与 `order/lookup` 同一结果；等键改正文或附件顺序 → `conflict`（HTTP 409，WS 同）；另一 principal → `not_found`；未 provision 的有效人类凭据 → `not_found` 且不新增 principal 行；旧服务端 404 只判能力缺失；另一进程全程只读核对 DB 摘要与 journal 字节；容量饱和时既有键仍可查询。WS 腿用 proof-backed resume。

门控关闭：POST/WS 创建、幂等 Map、`/api/orders/request` 404（无 state）、`order/lookup` `unknown_method`、无新表，均与今天一致。

## 与已撤回接线的区别

只保留其“冻结 ID 与 eventId、预留后追加”的形状。判定改由 B 见证的 `inspectJournalWitness` 完成，不用 journalTail；预约在完整 envelope 之后、首字节之前一次落盘；失败与重启都基于同一见证；释放与复用只发生在经证实的未写。这样才覆盖缺 LF、文件替换、错误 ID 与响应损坏。