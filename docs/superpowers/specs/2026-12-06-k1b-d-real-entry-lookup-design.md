# K1b D 真实入口接线与只读查询

本设计承接[持久请求裁决](2026-12-06-k1b-d-request-adjudication-design.md)，把已在[隔离见证测试](../../../tests/k1b-strict-witness.test.ts)证明的预约、追加与查询裁决接到真实普通创建入口，并新增一个只读查询面。路线 A 不变，JSONL 仍是提交证据。全部接线由 `requestLookupFixture` 门控：默认关闭时除初始化参数外不创建表、不写行、不改任何现有入口，行为与今天完全一致。本片不重放已撤回提交 `673a764` 的 journalTail 判定，也不宣称恰好一次执行。

## 普通创建的冻结预约

只门控落在**普通新建**：`idempotencyKey` 存在、调用者已解析为 principal、且请求没有 `threadId`、`escalate`、`replace` / `replaceOrderId`。跟进（带 `threadId`）、升级、替换、无键创建仍走原路径；跟进的下一切片只复用既有 Thread、不预留 Thread ID。指纹固定为 `sha256(canonicalJson([1, parsed, attachmentIds]))`：`parsed` 是 `CreateOrderParams.parse` 去掉 `attachments` 与 `idempotencyKey` 后的有效输入（默认值、正文、显式/省略等价），`attachmentIds` 保留原顺序与重复。POST 重试与查询必须用同一函数算同一值。**门控开启时该指纹同时取代进程内 Map 的 `canonicalJson(p)` 哈希**（`daemon.ts:3773`），使同进程重试与跨重启裁决用同一冲突判据；门控关闭时 Map 哈希不变。两种哈希对「省略 kind vs 显式默认值」的判定不同，混用会让同进程与重启后的冲突结论漂移。

预留的 Thread/Order ID 在 `createOrder` 判定门控后即冻结，作为可选参数传入 `createOrderInner`（`threadId = prior?.threadId ?? reserved.threadId ?? ulid()`、`orderId = reserved.orderId ?? ulid()`），不再第二次分配。envelope 的 eventId 在构造 `order.created` 时冻结：`localEnvelope`/`emitEvent` 增加可选 `eventId` 参数（仅本门控传入），使见证的帧与真正追加的字节是同一序列化结果。

门控下新增的普通创建不再直接 `emitEvent(order.created)`，而是显式拆成：`localEnvelope(order, {type:"order.created", order}, actor, reserved.eventId)` → `prepareCreationWitness` → 落行 → `recordEvent(env)`。行只在**首个 journal 字节之前**、且在 envelope 完整构造之后写入；新建 Thread 用确定性 stage 名（`.cafe-witness-<reservedOrderId>`）创建空的 staged 文件，重试时复用仍为空的同名 stage；既有文件则直接对原文件准备。随后一次性写入 `(principalKind, principalId, requestKey, fingerprint, reservedThreadId, reservedOrderId, witness, journalPath, createdAt, expiresAt, state = reserved)`。`journalPath` 由 `meta.file` 记录并限制在 `Home/sessions/` 内，创建前不再有次级 await。插入失败（容量）在首字节前拒绝。该门控下 `writeRecordedEvent` 对 `order.created` 的 `appendEvent` 改为 `appendWitnessedFrame(file, witness, Buffer.from(JSON.stringify(env)+"\n"))`，它是唯一写入者；见证未落行就绝不追加。只有 `inspectJournalWitness` 返回 `unwritten` 且指纹相符时才允许复用预留 ID；重试在新边界重算见证并更新该行。

## 提交后原响应、失败与重启

`appendWitnessedFrame` 返回 `complete` 后才把行推进为 `committed`。`createOrderInner` 返回后、对调用方发送前，把原响应 `{threadId, orderId, decision}`（精确两个 ID 与当时公开的 `RoutingDecision`）持久化为 `responded`；读取时须再次校验 ID 与 witness 一致、`RoutingDecision.safeParse` 通过，否则 `unresolved`，绝不从当前路由推算旧响应。

创建抛错时按行内 witness 调 `inspectJournalWitness` 结算：`unwritten` → 保持未写、允许同键同指纹重试复用；`complete` → `committed`（即使路由阶段抛错或取消）；`unknown` → `unresolved`。不使用 `journalTail`、整文件扫描或 `seen`。没有进入边界而失败时不插入行、也不留字节，调用方从未拿到 ID，可安全地按普通新请求重试。

重启时 `settleReservedRequests()` 在 `startServer`、`recover()`、`finishOrderRecovery()` 和 Root 连接之前同步执行：只读 witness 与 journal，把 `reserved` 行判成 `unwritten` / `committed`，或在原响应已存在时恢复 `responded`；不建投影、不发布、不派送、不投递，未决 scope 与 receipt/派送隔离。结算完成前查询不对外提供（HTTP 尚未监听，或返回 `unresolved`）。

## 只读查询面

HTTP 用 `GET /api/orders/request?key=…`，注册 WS 用 `order/lookup`，两者共用同一解析与结果。入口与创建一致：要求 loopback 或 Root-CA 验证的 TLS，且只接受一种凭据（`x-cafe-order-owner` 或 `x-cafe-connector-key`；WS 用已注册 Agent 或等效凭据）。门控关闭时 HTTP 返回 404、WS 不注册而由旧端返回 `unknown_method`。

身份解析**只读**：仅查 `getCallerPrincipal` 与已注册 Agent；绝不调用 `putCallerPrincipal`、不生成 `ulid`、不从摘要派生替代 ID。凭据有效但本机没有已存 principal 时返回 `not_found`。查询先核对 principal、request key 与指纹，之后才读 journal；指纹不同返回 `conflict`。

结果并集与 fixture 一致：`responded {response}`、`committed {threadId, orderId, eventId}`、`unwritten {threadId, orderId, eventId}`、`unresolved`、`not_found`、`conflict`。witness `unknown`、响应结构不合格、行过期（`now >= expiresAt`）均给 `unresolved`；witness `unwritten` 只报告经证实的未写与预留 ID；`complete` 且无响应给 `committed`。HTTP 映射：`not_found` 404（响应体始终带 `state:"not_found"`），`conflict` 409，其余 200。旧服务端的 404 没有该 `state`，客户端据此判为**能力缺失**，绝不解释为未写，也不自动重发 POST；WS 的 `unknown_method` 同理。

## 范围与预算

本片只接普通新建；跟进、升级、替换、无键入口、Connector/Discord 消费与跨 Host 重连都在后续切片。门控关闭时不建 `request_records` 表、不注册方法、不加路由。fixture 表预算：最多 1000 行；单行 witness/evidence ≤ 8 KiB、原响应 ≤ 64 KiB；终态保留至少 10 分钟（沿用幂等窗口），未决/未写行不按普通 TTL 淘汰；表满时只在首字节前拒绝新预约，既有键仍可查询。见证/查询的读字节上限复用 B 的有界缓冲。

## 验收

- 真实 HTTP 与已注册 WS 各做一次丢响应：在 journal 出现该 `order.created` 完整帧后 `SIGKILL` 守护进程；重启后同键同指纹重试（POST）与查询（GET / `order/lookup`）返回原两 ID 与原 decision，journal 中该 scope 仍只有一条创建帧，投递/执行计数仍为 1。
- 等键改正文或附件顺序 → `conflict`（HTTP 409，WS 同）；另一 principal 即使知道键 → `not_found`；未 provision 的有效人类凭据 → `not_found` 且不新增 principal 行。
- 三个断点：预约行已落、journal 未写 → 查询 `unwritten` 且 ID 可复用；完整帧已落、原响应未落 → `committed`，重试不二次追加；原响应已落、未发送 → `responded` 原值返回。另一进程全程只读，核对 DB 摘要与 journal 字节未被查询修改。
- 门控关闭：POST/WS 创建、幂等 Map、`/api/orders/request` 404、`order/lookup` `unknown_method`、无新表，均与今天一致。旧服务端 404 只判能力缺失。

## 与已撤回接线的区别

只保留其“冻结 ID 与 eventId、预留后追加”的形状。判定改由 B 见证的 `inspectJournalWitness` 完成，不用 journalTail；预约在完整 envelope 之后、首字节之前一次落盘；失败与重启都基于同一见证；释放与复用只发生在经证实的未写。这样才覆盖缺 LF、文件替换、错误 ID 与响应损坏。