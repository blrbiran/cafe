# K1b D 第一片：不创建新单的持久请求裁决

**状态：第一片已实现并通过隔离验收；整体仍未过门。** 已交付：fixture 门控的 `request_records`、只读查询、冻结 Thread/Order ID、响应持久化、重启裁决与重试守卫、Connector 追回已提交原单。未交付：冻结 `eventId`、journal 文件身份/偏移、重启后「继续路由」的接缝、真实 Connector 冷启动矩阵。 承接 [D 的持久裁决设计](2026-12-05-k1b-durable-request-retry-design.md) 与 [独立评审门](2026-12-05-k1b-prerequisite-proof-design.md#独立审查后的-bd-实施门)。本片把身份隔离推进到**持久记录 + 只读裁决入口**，并在 fixture 门控下验证；生产入口与协议代际不变。

## 第一版被审查否掉的地方（修订依据）

1. **只换 Map 不够。** `orderId` 在 `createOrderInner` 内生成，创建追加后仍可在投影、发布、路由中失败，外层 catch 删除 key；仅把内存 Map 换成持久表，仍留下「完整 JSONL 已写、SQLite 仍 reserved」的窗口。
2. **替换另走一路。** replacement 在通用 witness 之前追加，不能复用普通创建的裁决。
3. **首次追加前必须冻结。** 需要在首次 append 前冻结 Thread/Order/event ID、前置事实和有界日志证据；重开时核验完整 LF 帧。旧恢复会漏掉「无投影首单」，本片不依赖旧恢复。
4. **只读入口不能注册身份。** 现有 human resolver 会 `putCallerPrincipal`（写入）；查询必须只读，不得因查询产生新身份。
5. **客户端不够。** Discord 有 key 无 ID 时直接跳过，启动只恢复已知 ID；只改解析不够，需要「有 key 无 ID」时的追读语义。
6. **能力面收窄。** 第一版同时给了 HTTP 与 WS 两个入口，超出「先证错误 details 兼容」的门。本版先只交付 HTTP + fixture 门控的 WS 查询，错误 details 单独验。

## 合同

1. **只读裁决。** `GET /api/orders/request?key=…`（loopback 或 TLS）只查询，**绝不创建**。识别 principal 时使用只读解析路径（不存在时不写入新 principal）。
2. **键与指纹。** 主键 `(principal.kind, principal.principalId, requestKey)`。指纹是版本化规范化的有效请求；指纹冲突返回 `idempotency_conflict`，不迁移键。
3. **冻结与状态。** 首次 append 前持久写记录，状态 `reserved`，同时冻结 `reserved_thread_id`、`reserved_order_id`、`reserved_event_id`、前置事实，以及**journal 文件身份、预期起始偏移与精确帧字节**(用于重启核验)。`localEnvelope` 必须接受冻结的 `eventId`（由 `emitEvent` 透传），`createOrderInner` 的首次与重试都使用冻结的 Thread/Order ID。成功后 `committed`（追加完成）→ `responded`（原响应已持久）。
   - 进程中断不会进入 catch：重启时按持久化的文件身份、偏移与帧字节核验完整 LF 帧——完整则推进 `committed`，缺失则 `unwritten`，坏/不匹配则 `unknown`。异常路径仍用 `confirmAssignmentAppend` 同类有界证据裁决。
   - 该核验只覆盖本片记录的单帧，不是通用 JSONL 见证，也不复用 B 的创建见证。
4. **裁决结果。**
   - `responded` → 原响应。
   - `committed` 无原响应 → `order_committed` 错误 + `details: { threadId, orderId }`，不新建。
   - `unwritten` 且前置事实匹配 → 允许同 key 沿原 `reserved_order_id` 创建。
   - `reserved`/`unknown` → `request_unresolved`，保留。
   - 无记录 → `not_found`。
5. **身份隔离。** 其他身份得 `not_found`；凭据撤销后不能读结果，但事务事实保留。
6. **生命周期。** `reserved`/`unknown` 不按 TTL 淘汰；`responded` 至少保留 10 分钟；容量按条数/字节，满额只拒绝新尝试，既有 key 仍可查。
7. **fixture 门控。** 新查询入口与错误 details 只在 `RunOptions.requestLookupFixture` 下启用；生产行为不变。

## 实现接缝

| 位置 | 改动 |
| --- | --- |
| `packages/protocol/src/index.ts` | `Methods.orderRequestLookup`；`RequestLookupResult` 与 `RequestRecordState` 类型。 |
| `packages/daemon/src/store.ts` | 表 `request_records`（主键三元组；`fingerprint`、`state`、`reserved_thread_id`、`reserved_order_id`、`reserved_event_id`、`thread_id`、`order_id`、`response_json`、`preconditions_json`、`journal_path`、`journal_offset`、`frame_bytes`、`created_at`、`updated_at`、`expires_at`）；`getCallerPrincipalReadOnly()`（不写入）。 |
| `packages/daemon/src/daemon.ts` | `createOrder` 的 key 分支先 `reserveRequest()`（冻结 ID、前置事实、journal 身份与偏移），再走现有 append；`createOrderInner` 接受可选预留的 Thread/Order ID；`localEnvelope` 接受可选冻结 `eventId`（`emitEvent` 透传）。新增 `lookupRequest()` 与启动期 `settleReservedRequests()`（核验冻结帧，推进 committed/unwritten/unknown）。 |
| `packages/daemon/src/server.ts` | fixture 门控的 GET 路由；错误 catch 支持可选 `details`（旧客户端只读 `error/message`）。 |
| `packages/connector/src/discord-core.ts` | 有 key 无 ID 的行：先查询，得 `order_committed` 则写入原 ID 追读，`not_found` 才允许平台重投创建。 |

**不做：** 不改 `PROTOCOL_VERSION`；不改无 key 请求；不在本片做跨 Host 通用重连（依赖 C）；不把 `order_committed` 说得比证据更强。

## 验收（负对照按审查意见重做）

1. **真实 HTTP**：同 key 同指纹两次 → 同一 Order；改正文 → `idempotency_conflict`。
2. **身份隔离**：human 与 connector 同裸摘要、同 key → 各自原单；撤销 principal 不能读；**查询不产生新 principal**（断言 `caller_principals` 行数不变）。
3. **已提交无原响应**：在普通创建**追加后、路由前**杀进程（受控 IPC），**重启 daemon** 后同 key 查询得 `order_committed` + 准确 `{threadId, orderId}`；断言实际执行计数为 1（不是 0，也不是 2）。此项要覆盖旧恢复会关单的路径，并需先有「恢复后安装已提交 ID 并继续路由」的接缝；该接缝不在本片实现时，只证明查询返回原定位、不关闭原单，不宣称执行一次。
4. **原响应持久**：`responded` 后**重启 daemon** 重放返回原值（同进程会命中旧 Map，必须重启）。
5. **未写重试**：`unwritten` 且前置事实匹配 → 沿原 `reserved_thread_id`/`reserved_order_id`/`reserved_event_id` 创建一次，断言三者都未重新分配；前置事实变化 → 冲突。
6. **过期/降级**：记录过期返回 `not_found` 不补造；旧服务端无该能力时旧 POST 不变。
7. **负对照**：回到内存 Map 后同一丢响应场景产生第二单，证明测试有效（**重启 daemon 后实际重 POST**，不是只做 GET）。
8. **Connector 消费**：假 Discord 平台覆盖附件、`/new`、进程重启和原响应丢失；真 daemon 留一条 creation，追原单且保持原附件；有 key 无 ID 时通过查询拿回原单而不是跳过。
9. **预留帧核验**：在「写 reserved 后、append 前」中断，重启后为 `unwritten`；在 append 后核验，则 `committed`；破坏帧字节则 `unknown` 且不补造。

报告读行、记录条数与最老未决记录年龄；不做生产 p99 声明。

## 已实现与已验证的范围（第一片）

- `requestLookupFixture` 打开时才建 `request_records`，`GET /api/orders/request` 才存在；关闭时表不存在、路由 404、查询不产生 principal（`tests/request-lookup.test.ts`）。
- 带 key 的创建在首次 append 前写入 `reserved`（冻结 thread/order ID、指纹、前置事实），成功后 `responded` 并持久原响应；重试先按指纹冲突 → 原响应 → `order_committed` → 未决的顺序裁决，不会新建第二单。
- 进程重启后，`settleReservedRequests` 用「journal 末尾是否有完整 LF 帧 + 该 Order 的创建帧是否存在」把 `reserved` 判为 `committed`/`unwritten`/`unknown`；坏尾一律 `unknown`，不补造。
- Connector：无 ID 的 outbox 行先只读查询；`committed` 则写入原 ID 追读，`404`（旧 daemon）则保持未决，平台重投不会被当成新单。
- **未证明**：冻结 `eventId`（当前仍由 `localEnvelope` 生成）、journal 文件身份与偏移的持久核验、重启后安装原 Order 并继续路由（因此「执行恰好一次」未宣称）、真实 Connector 冷启动与精确长历史回补。以上仍是过门条件。

## 停止条件

- 若「已提交但无原响应」无法与「未知」区分，只返回 `request_unresolved`，不猜测。
- 若错误 details 无法在不破坏旧客户端的前提下表达，先单独评审错误形态；不改协议代际。
- 若持久化改变普通成功路径的延迟或失败语义而未通过回归，本片可回退到内存 Map（fixture 不外泄能力）。

## 与 C 的关系

D 的跨 Host 重放验收依赖 C 的能力门；C 未过门时，D 只在「已知可达」的本 Host 路径验收，不宣称通用重连。