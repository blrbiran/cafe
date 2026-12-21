# Cafe 已关闭 Order 的历史补齐

Round 174 设计稿，独立评审通过首批范围。覆盖 #474 和 #376 的 Root → child 历史路径。沿用协议 10、schema 14 和现有 TLS 日志权限。首批要求一个现有 `log/prior` 响应返回完整前缀。发送端、请求及响应结构均沿用现有实现。

## 目标与范围

升级后的 child 应自动补上已关闭 Order 漏收的 legacy `order.routed`。用户重新读取 `cafe thread` 即可看到原路由，原有的关闭状态、答复和后续回合仍然有效。故障时应能从 health 和 `cafe doctor` 查到缺口或核对失败的原因。空 Home 已经能按顺序重放这类 Root 历史，保留这条路径及其验收。

首批可写对象是已有对应创建和实际 `order.closed` 的远端 Order，其中只缺一条旧的独立公开路由，该路由没有 assignment 引用。已持有旧 `order.cancelled` 的案例纳入此范围，路由必须发生在取消前。只由 replacement 隐式关闭、缺失关闭或取消、其他事件类型、带现代 Host ID 或 assignment 引用的行，以及 plaintext child → Root/peer 的旧历史，均在本次自动写入范围之外。后者仍须遵守现有已认证来源检查，#376 继续保持部分解决。

## 依据与取舍

#474 的现场记录显示，child 已有 4 个 synthetic creation 和相应 close，Root 持有 4 条未落到 child 的 routed。其中一笔先取消再关闭。child 的 `legacyHistoryReplay376` 已经写入，`fromRoot` 游标也已经越过缺口。旧导入器在各库独立编号，Root 路由的 `origin_seq=2` 在 child 可能已被 close 或 cancel 占用。以该位置比较身份会把不同事件当成同一条。现有 `writeRecordedEvent` 在 close 检查返回 `consumed`，所以这四条缺口也没有 refusal 可供重试。[现有 replay 设计](2026-12-18-cafe-legacy-history-replay-design.md) · [双库对账设计](2026-12-12-cafe-legacy-history-reconciliation-design.md) · [接收端](../../../packages/daemon/src/daemon.ts) · [close 检查](../../../packages/daemon/src/event-preparation.ts)

- **再从零读一遍。** 可以重新见到旧事件，仍需从发送端取得足够证据，并且会重新传输和检查整个相关日志。若沿用 `ReplicationRefusals.modes()` 的启动行为，任何永久拒绝还会让整条链路在每次启动时重读。
- **重排 child 的 journal。** 可恢复物理顺序和现有 reducer 的折叠顺序，代价是改写已有 `seq`、处理历史分页及 JSONL 导出，并重建衍生状态。四条已关闭历史的收益不足以承担这些改动。
- **按 Thread 核对 Root 历史，按 Order 补写。** 采用此方案。复用现有索引、认证连接、`log/prior` 和事件 append。核验和写入都有界，修复记录只进入历史。物理存储和分页继续按本地追加顺序，路由保留原发生时间。这一批提供原路由及其时间，完整时间线的重新排序和 Thread 摘要重建属于独立功能。

## 定位已有缺口

- 当前已认证 Root 的 `fromRoot` 链路第一次正常到达 `live` 后，child 开始一次后台核对。捕获 child 索引的上界，使用独立的版本化 `kv` 进度，记录 Root Host ID、来源 log ID、本地扫描上界及最后处理的索引键。按小页推进，完成后后续启动直接读完成标记。已有 `legacyHistoryReplay376=true` 的 Home 同样运行这次独立核对。Root 离线时等待重连，工作在链路可用后自动继续。
- 用现有部分索引 `events_thread_history(thread_id, seq)` 做 keyset 分页，按索引原谓词取小批候选元数据。仅保留缺 `event_host_id` 的普通创建，以及已存在 Thread 中精确 Order 的候选。用 `(order_id, type, seq)`、`events_previous` 和 event ID 主键点查该 Thread/Order 的 creation、route、close 和可能的 replacement/cancel。创建内已有路由、已持有独立路由、未关闭、已删除等正常情况在本地结束。普通创建和 synthetic `<orderId>:created` 均可入选。发现阶段只读取索引和必要元数据，有候选才读取少量创建、关闭等 envelope。SQL 限制的是**实际走过的索引项数**，筛选在限额之内完成，防止一页为了找够候选扫完整个索引。
- 正常 `fromRoot` 收到未持有、满足既有 legacy 来源及形状检查、没有 assignment 引用、却被已有 close 挡下的 `order.routed` 时，留下具名拒绝。首次定向扫描可以独立补回满足条件的行。扫描已经结案后收到的路由仍然可诊断。空 Home 按原顺序写入，普通 close 规则继续适用。
- 已有缺口通过索引找出，修复后的路由本身就是完成凭据。相邻的同 Thread 候选共用一份有效前缀。启动扫描按页做持久检查点，遇到暂时失败时先保存这页已完成的部分。写入或确定性诊断落地后，再将相应工作记为完成。崩溃时最多重查未记下的一页和在途 Thread。保留业务事务与复制 cursor 的原有含义。来源 log ID 变化可以触发新一轮定向核对，同一 log ID 的常规进程重启和 epoch 变化保留本地扫描进度。

## 从 Root 取得证据

使用已挂载的 TLS uplink，child 端 link mode 为 `fromRoot`，且 `peer.hostIdentity.hostId` 等于当前钉住的 `rootHostId`。请求沿用 `log/prior` 的 `threadId`、`id`、`gen`、`epoch`、`before` 和 `cursor`，`before` 取该链路已正常确认的位置加一。Root 仍只在已挂载 link 上、按现有 `sinceOf(threadId, peerKeys)` 提供已提交的相关 Thread 历史。申请核对某个 Order 的资格仍来自接收端已持有的记录。Root 上的 Thread 参与门槛、对等链路和 bootstrap 规则继续适用。复用 [log sender](../../../packages/daemon/src/links/sender.ts)、[log receiver](../../../packages/daemon/src/links/receiver.ts) 和 [Store 日志范围扫描](../../../packages/daemon/src/store/log-scan.ts)。

一次核对绑定当前 link 对象、代次、log ID、已确认 epoch 和固定前缀。同一 link 在任何请求回调和写入前仍须有效，响应必须匹配请求的代次和 Thread，entry 的 `pos` 必须是安全整数、严格递增且在前缀内。普通 `log/prior` 响应只回显代次和 Thread，发送端只检查 log ID，所以依赖已确认的正常分页及同一存活连接绑定日志。连接替换、位置重置、epoch 或 log 身份变化均使在途证据失效，待新链路正常核定前缀再重试。接收端只使用同一应答中的 Root `LogEntry.pos`，并检查指向该 Order 的 `order.replaced.previousOrderId`。

补写条件须全部成立。

1. **同一创建。** 两端均只有该精确 Thread/Order 的一条普通创建，创建内均无路由。先校验创建的 envelope 与内部 Order 三元组，包括 `from.host`。用现有 `sameCreation` 兼容 scaffold 的 `<orderId>:created`，canonical 创建继续核对 Order 内容。synthetic 比较沿用历史例外的标识、owner 与 `createdAt`，因此仍须同时匹配关闭和路由规则。收到不同创建或多个创建视为冲突。root attestation 是现有来源依据，当前主机名、更名关系或任何本地位置都不能单独证明过去的 owner。
2. **同一实际关闭。** 两端各有唯一的实际 `order.closed`。根日志和本地 journal 必须持有同一个 close event ID，并核对 Thread、Order、类型、owner 来源字段、事件时间和 terminal payload，忽略可独立编号的 `originSeq`。使用 raw journal row，`orderCloseView` 对 replacement 生成的 `:previous` 只是视图。发现 replacement 指向该 Order、不同或多个实际 close、关闭内容冲突，均不能构成这一批的补写证据。
3. **一条明确早于终止的路由。** 在已完整核对的 Root Thread 前缀中，该 Order 只有一条独立 `order.routed`，且 `created.pos < routed.pos < closed.pos`。它必须符合当前 envelope 和 `publicRoute` 检查，没有 assignment，且 `eventHostId` 缺省。它的 `host` 必须与 Root 创建记录的 owner 相同，关闭也必须一致。沿用已认证 Root 对 legacy 行的 attestation，遇到冲突的来源字段就拒绝。仅对本地确认为远端镜像的 Order 写入，`originHost` 亦须与所记录的旧来源相容且不能被识别为接收端自身。路由、取消、关闭的相对位置只读 Root rowid，`at` 只用来核对同 ID 的内容和显示时间，`origin_seq` 只作为已有存储字段处理。
4. **取消或替换。** 若该 Order 有显式 `order.cancelled`，需要两端已经持有同一实际取消行（event ID 和内容，沿用关闭的比较范围），Root 满足 `routed.pos < cancelled.pos < closed.pos`，且 close 的状态为 `cancelled`。`closed.status=cancelled` 但双方都没有显式取消行时，仍以实际 close 为界。单边取消、多个取消、取消后的路由、replacement 的衍生关闭和通知端合成的取消都缺少足够证据。仅在该 Order 的范围内检查，其他回合的取消或 replacement 不影响它。
5. **本地仍可收。** 写之前在同一写入单元中重读 creation、close、取消、route 和现存 Thread，并确认该 Thread 未处于 orphan repair。定向补齐采用比正常 `log/prior` orphan 路径更保守的墓碑判断。任何尚存的 manual 或 retention 墓碑都禁止补写，包括此后已重建 Thread 的历史，核对期间发生的删除优先。定向核对使用独立的接收上下文，执行现有 horizon 约束和上述墓碑判断。

精确 close ID 和 Root 日志顺序回答的是“这条记录在 Root 的哪个 close 之前”。创建、取消、来源、唯一性和当前本地状态回答的是“它是否能补到这里”。任一证据缺失时只留下相应诊断。Root 完整返回匹配的创建及关闭，且没有独立路由，也没有一条已经观察到的路由拒绝时，正常结案为无历史缺口。`none` 无法区分 Root 没有历史和 child 没有参与权限，不能用来证明已完整。

## 提交与读取

把上述证明作为 daemon 内部的专用写入入口，证明与普通接收共用 envelope、公开路由、准确所有权上下文等现有校验。保持 `allowsEventAfterClose` 的原有行为。普通 `writeRecordedEvent` 会经过 `updateMeta`、`publishRecordedEvent` 和 `replayAfterRecordedEvent`，其中迟到的 `order.routed` 会在当前回合把 status 改回 `delivering`、重置目标状态，还会重放 pending events/relays。这里直接复用经 writer lease 的 Store append、日志 epoch、事务、JSONL mirror 和搜索补齐，省掉整条实时消费链。仅插入原 routed 的 ID、时间、来源和 payload，分配新的本地 `seq`/rowid。维持关闭、当前回合、结果、targets、活动时间和 Thread 元数据，已有打开的其他回合照常工作。没有 live thread 通知、任务或 agent 唤醒、分派、final 仲裁、补写 close 或 pending replay。从 child 发出的 TLS 日志仍只能发送自身 origin，旧的 Root 行不会回传。普通 `cafe thread` 的下一次读取按原追加分页即可显示该行，记录上的原时间会早于关闭时间。现有行、分页键、计数和原文件导出位置维持其各自含义，正常 append 派生的统计和导出只处理新增行。

幂等键是原 event ID。若主键已存在，核对 exact Thread/Order、类型、记录的来源和 payload，再决定是否已经补齐。真正的 ID 冲突或不同的本地 route 均留证并跳过。旧 `origin_seq` 冲突继续使用 Store 既有的保留事件逻辑，冲突时只给新行存 `origin_seq=NULL`，同时移除其 envelope 的 `originSeq`，保留 `originHost` 并增加 `replication.originSeqReused`。空位可照原值保存。无须修改被占用的位置、编造新位置或写第二条 creation。重启后用本地 journal 和真实的 close 判断仍然成立，运行期计数只用于对账。需要在实现中核对重启时正常恢复、查询、镜像和搜索对晚追加的行为，尤其是 `recover()` 对打开的最新 Order 的回放。若受支持的关闭历史会在任何恢复分支中被当作实时路由重新折叠，应在该分支的 terminal 事实边界阻止它，切勿把晚追加直接喂给实时 reducer。

## 进度、拒绝和资源预算

- 链路最多一条定向请求在途。普通 paging/orphan repair 可以抢占它，迟到的定向回复作废，不耽搁正常复制。每个 Thread 一次核对只取一份现有 `log/prior` 响应。以 `done=true` 且响应不超过 1 MiB、500 条为首批的完整证据边界。超预算、`done=false` 或空答复只留下具名诊断，继续处理其他候选。发送端 `threadRows` 及 cursor 行为保持原样。日常路径继续使用现有索引和查询。
- 已识别的缺失事件走现有持久 `replication.refusals`，保留 Thread、Order、event ID、类型、来源和有界原因。`closed_history` 不进入 `modes()` 的启动重读，普通 `consumed` 也不能清掉该记录。成功追加时在同一组中清除拒绝。其他拒绝保留现有行为和保留期限。没有可信缺失 event ID 的情况（例如 `none`、超预算、来源缺失 close），在核对进度的有界摘要中留下最近五条 Thread/Order、参考 close ID 和原因。health 和 doctor 显示无法核对的合计数。参考 close ID 只作为诊断锚点。
- 断线、过期回调或暂时的 Store 错误让定向任务有退避地继续，普通复制仍推进。相同证据下的确定性不匹配、不可核对或范围超限只取一次结果，重连/重启继续显示诊断。新来源日志、新证据或修复策略版本变化才可重新核对这笔。既有 #376 首次重放和真正日志失配恢复遵循原合同。定向修复的进度始终独立于 `log_received`、`priorCursor` 和 orphan 标记。

## 验收

| 场景 | 可观察结果 |
| --- | --- |
| 空 child 顺序重放 | 旧 creation、route、agent evidence、close 按现有 #376 attestation 通过。synthetic creation 去重、冲突拒绝及 `subthread.closed` 现有用例仍过。 |
| 模拟现场升级 | disposable Home 已有旧标记、推进后的 `fromRoot` 位置、synthetic creations、实际 close 和 4 个缺失 route，含显式 cancel 案例。当前版本连上已认证 Root 后自动补齐 4 条，`cafe thread` 从本地读到原 ID 和时间。重复联网、重启和同一行再送均零重复写，原先的 close/cancel 仍占原位置。检查冲突四条为 NULL 和正常成功时的 `originSeqReused` 变化。请求记录证明修复只发定向 `log/prior`。 |
| 表示与副作用 | 修复最新已关闭 Order 或保留旧 Order 时，修复前、提交后及重启后的终止状态、回答、目标状态和活动时间一致。另一个正在执行的回合不被打断。无实时通知、分派、pending replay、新的取消/关闭或 child 反向上传。搜索/JSONL 正常消费新增 journal 行，已有 API 分页连续性正常。 |
| 不充分或冲突的证据 | 以下样本均零修复写入，并在历史核对适用处有具名诊断。同 ID 不同内容、另一个 Thread/Order、造同 `origin_seq`、同毫秒的真正后置路由、时间先后与 Root rowid 相反、缺/多条 close、不同或缺 creation、缺/多条取消、replacement 派生 close、双路由、私有 route、现代 assignment 路由、来源另一个 Host，以及分页中断或缺少参与权限。真正按 Root 顺序在 close 之前但与 close 同毫秒的合法路由仍可补。 |
| 隔离、失败和恢复 | 普通 live、plaintext uplink、child → Root、direct peer、非当前 Root、同一 `logId` 的旧响应都不能得到新写入权限。manual/retention tombstone 或期间删除不复活。短断线、暂时失败、提交前后崩溃、恢复时切换 epoch/log ID 均复测。确定性拒绝和 `none` 等无结论在重启后仍可见，且不会触发重读整条日志。普通 close 后规则、orphan repair 和正常游标无回归。 |
| 性能与 field 对账 | 用旧 schema 形状升级后的 disposable DB 和大量无关 Thread 检查 `EXPLAIN QUERY PLAN`。记录每页候选读取数、发送的 Thread 数、字节、事件循环延迟和新增写量，验证工作随候选历史增长，正常复制和前台读路径的开销没有随无关日志体积增长。运行相关 `tests/log-*`、`tests/host-event-auth*`、`tests/replication-*`、`tests/recovery-delivery*`、`npm run test:stress`、`node scripts/check-hub-follow.ts`。推送前用 `node scripts/perf-read.ts` 校验正常读路径。现场以获准的只读 Root/child 对账和升级后观察确认四个精确 Thread/Order 的结果，真实机器上的四条仍待验证。 |

独立评审优先核查晚追加是否会被重启流程重新解释、索引切页是否真有界，以及 `origin_seq` 碰撞是否会让任一场景误判。若可信定向读取可行但无法安全隔离写入和恢复副作用，先交付自动诊断并把 #474 保留为部分解决。只有真实缺口按上述约束补齐，才宣告自动修复通过。
