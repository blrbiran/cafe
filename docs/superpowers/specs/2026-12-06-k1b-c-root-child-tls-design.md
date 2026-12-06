# K1b C 下一片：Root→子 TLS 的实际投递进度

本文是[持久发送义务](2026-12-06-k1b-c-assignment-delivery-obligation-design.md)的**追加规格**，只做其中「验收次序」第 2 条的第一格：**Root→子、TLS、一条已提交的普通 `order.assigned`**，在全新隔离 Home 中证明接收端的实际持久进度、丢失应用 ACK 后的同 ID 重投，以及收发两端真实重启后 runtime 恰好执行一次。

上游依据：[Round 78 交接](../../handoff/handoff.md)（C 只有隔离源端义务，接线已撤回）、[架构总纲](../../specs/2026-12-04-cafe-architecture-roadmap.md)（上下文，不在此重新应用）。路线 A 与 JSONL 事件权威不变。**已撤回的 `deliveryFixture` / `order/relay-durable` / `outbound_deliveries` 不作为补丁重新应用**；下文引用它只为记录它失败在哪。

本文只交规格。实现计划与代码在独立评审通过、项目负责人确认后另起。

---

## 1. 现有接缝：能复用什么，缺什么

按「读到的代码」记录，不按设计意图记录。

| 接缝 | 位置 | 现在证明什么 | 缺什么 |
| --- | --- | --- | --- |
| `prepareAssignmentWitness` / `inspectJournalWitness` / `appendWitnessedFrame` | `packages/daemon/src/journal-witness.ts` | 有界读取的 `unwritten` / `complete` / `unknown` 三态，绑定 dev/ino、起点、前驱摘要与 LF 帧摘要；只接受 `relayMode: "strict"` 且不含正文的 reference | 只被隔离夹具调用，daemon 的追加仍走旧 `appendEvent` |
| 单槽源端义务 | `tests/fixtures/k1b-assignment-obligation-child.ts` | 预留先于首字节、满额在追加前拒绝、SIGKILL 后按 scope 重开原 ID | 只在夹具进程里，不在 daemon |
| `commitAssignment` | `daemon.ts` ~4898 | `putOwnerDeliveryData("assignment", …)` → `writeRecordedEvent` → `consumeRecordedEvent`；异常按 `confirmAssignmentAppend` 分 `appended`/`unknown` | 预留不在写前；`unknown` 只进内存 `t.uncertainAssignments` |
| `performStrictTransfer` → `child.request(assignmentRelay)` | `daemon.ts` ~5011 / ~5028 | 有请求/应答的私有正文转交，检查 `hostReady` 与 `assignment-relay-v1` | 应答 `{accepted, assignmentId}` **不区分「新应用」与「已应用的重复」**；失败即 `relayFailure` 写 `order.failed` |
| `recordRelayProof` | `daemon.ts` ~6683 | 先向 owner 核 `assignmentStatus.active`，再按 `eventId` 去重把 creation+assignment 入日志 | 用 `findLastEvent` 逆扫全 journal；非有界见证 |
| `notifyLocal` → `putRecipientAssignment` → `orderDeliver` | `daemon.ts` ~5371 / `store.ts` ~580 | **接收端已有持久待交接行**：`recipient_assignments` 按 assignmentId 幂等、`BEGIN IMMEDIATE` 内查重、上限 5000、`expires_at` + `recipientInboxReclaimedThrough` 时钟回拨栅栏 | 行里没有精确 `assignmentEventId`、`ownerHostId`、来源认证身份；写在 `peer.notify` 之前但**没有任何东西在重启后重新驱动它** |
| `acceptRecipientAssignment` / `putRecipientAssignmentReceipt` | `daemon.ts` ~1782 / `store.ts` ~623 | Agent 侧持久收据（accepted），要求 owner 仍授权、Agent 精确匹配 | 收据 ≠ 交接 ≠ 执行；daemon 侧无「已交接」事实 |
| Agent 持久队列 | `protocol/src/cafeFile.ts` `managedAgentResumeStore.queue` | 500 条 / 64 MiB 上限；`put` 按 assignmentId 幂等；`claim` 只由 `markDispatched()` 在真正交给 runtime 时调用；重连清 `dispatchedAssignments` 后按 `isClaimed` 重放 | 是 Agent 进程的事实，不是 Host 的事实 |
| `recover()` | `daemon.ts` ~6935 | 重建 owner 侧 `Tracking`、`assignments`、targets；`pending` 且是 replacement 才 `resumeReplacementDispatch`，普通 `pending` 只 `armAck` | **普通 assignment 的 `pending` 重启后不重投**；镜像 Order（`order.from.host !== this.host`）直接 `continue`，接收端毫无恢复 |
| 握手 | `onChildDaemon` ~7347 / `dialRoot` ~7630 | Root 侧 `host/ready` 才 publish；子侧 `registry/sync` 完成后才 `flushBackfill` | `hostReady` 早于子端 uplink 就绪，不能当重试触发点 |

**结论：接收端的「持久待交接项」已经存在且可复用，不需要新表。** 缺的是三件事：预留没有接到真实写路径；`assignmentRelay` 的应答不能证明「已应用」；重启后没有任何东西按持久证据重新驱动交接。

## 2. 本片边界

**做：** 一个 Root、一个已 enrolled 的子 Host，各自全新 `mkdtemp` Home；TLS；一条普通（非 replacement）`order.assigned`，目标是该子 Host 上一个带持久队列的 Agent；owner 就是 Root。覆盖写前预留与资格判定、丢失应用 ACK 后的同 ID 重投、**发送端与接收端在交接前各自真实重启**、runtime 恰好执行一次、握手门控、有界夹具预算，以及错身份/满额/已关闭的负对照。

**不做（各自另片）：** Root 写前的下游义务与上游确认分离；子→Root；Root 离线直连；明文代际；replacement / 取消 / 关闭 / 级联；真实创建与续单接线；生产 schema、配置开关、协议代际变更； Connector/Discord；物理断电、live Home、发布、迁移。

**明确不改的东西：** `store.ts` 的建表语句与 `recipient_assignments` 列；`appendEvent` 的补 LF 与 `readEventsFromOffset` 的归零；`FEATURES` / `CURRENT_FEATURES` / `RESERVED_ASSIGNMENT_FEATURES`（沿用已保留的 `assignment-relay-v1`、`assignment-receipt-v1`，**不新增 feature 名**）；`assignmentRelay` 的入参形状；compat `orderRelay` 对 strict 的拒绝；旧 `thread/backfill`；UI/heartbeat 实时路径。

## 3. 提交者：写前预留与可发送资格

### 3.1 冻结点

在 `commitAssignment` 已经构造出 `env = localEnvelope(t.order, {type:"order.assigned", assignment})` 之后、`putOwnerDeliveryData` 与 `writeRecordedEvent` **之前**，对 `relayMode === "strict"` 且 `assignment.targetHostId !== assignmentTargetHostId(this.host)` 的目标执行预留。此刻 `assignmentId`、`targetHostId`、`targetAgentId`、`bodyHash`、`deadlineAt`、`env.eventId` 与 `t.creation.eventId` 全部已定，之后不得二次分配 ID。

预留内容（一条记录，绑定不可变目标）：

- 单调代际：`homeId(this.store.home)`（已有的 Home 路径摘要）。**不用**协议号、也不用可变的网络 `hostId` 当代际。
- 来源 Host：`this.hostId`（TLS 证书身份），同时保存 `env.host`。
- 下一跳与最终收件人分别保存：本片下一跳＝最终收件人＝`assignment.targetHostId`；`targetAgentId` 独立保存。Root→子这一格两者相同，但字段分开，后续 Root 转发片才可分别推进。
- 精确 ID：`threadId`、`orderId`、`assignmentId`、`assignmentEventId = env.eventId`、`creationEventId`。
- `prepareAssignmentWitness(meta.file, env)` 返回的见证与帧字节。

**存储位置：复用现有 `kv` 表**（`setKv`/`getKv`），键形如 `strict-obligation:<assignmentId>`。不新建表、不加列、不改 `initialize()`。这是有意的取舍：本片只证明一条精确义务的语义，容量与索引留给后续片（见 §7 阻塞点）。

预留失败（见证返回 `undefined`、目标身份不可解析、超出本片条数预算）→ **在第一个 journal 字节之前**拒绝该目标，走既有 `targetFailed`，不写 `order.assigned`、不写私有 payload。

### 3.2 资格判定（三态，不能二值化）

重开或重试时，先按 scope（代际＋来源＋目标）取回记录，再 `inspectJournalWitness`：

- `complete` → **eligible**：可发送，且必须发送与预留完全相同的帧（同 `eventId`）。
- `unwritten` → 保留待裁决，**不发送**。本片不实现「证实未写后沿原 ID 续写」，那是 D 与后续片。
- `unknown` → 保留、不发送、不生成新 ID，落到既有 `t.uncertainAssignments` 语义并持久保留。

判定顺序固定：**先核 scope 与身份，再读 journal**。scope 不符、见证结构非法、帧摘要不符时 `readBytes` 必须为 0（沿用 `k1b-strict-witness` 已确立的负对照口径）。

### 3.3 发送与释放

`performStrictTransfer` 的 Root→子分支改走**有应答的应用确认**（§4）。只有拿到精确匹配的 `applied` 才删除该 kv 义务。`deferred` / 拒绝 / 超时 / 连接失效都保留义务。**不得**用 `ws.send()` 成功、`notify` 无异常、或 `child.request` 未抛错来推断已送达。

## 4. 接收端：应用确认与持久待交接

### 4.1 `assignmentRelay` 的应答扩展（加字段，不改形状）

现有 handler（`bindAssignmentHostMethods`，`daemon.ts` ~4993）在 `recordRelayProof` + `performStrictTransfer` 后返回 `{accepted:true, assignmentId}`。本片把返回值扩为：

```
{ accepted: true, assignmentId, applied: [creationEventId, assignmentEventId], state: "applied" | "deferred" }
```

`applied` 的**唯一依据**是接收端自己的持久事实，不是入参回显：

1. `verifyRelay` 通过（现有：canonical reference、`bodyHash`、creation/assignment 的 ID 与 `eventHostId` 一致性）。
2. 当前连接上已验证的 Host 身份：`fromRoot = peer === this.uplink && peer.hostIdentity.hostId === this.rootHostId`；`proof.assignment.targetHostId === this.hostId`。**沿用现有检查，不放宽。**
3. `recordRelayProof` 成功（owner 仍 `active`，两帧已在本机 journal）。
4. `putRecipientAssignment` 成功落行（新建或精确重复）。

四条全真才 `state:"applied"`，`applied` 取**本机 journal 中实际的 eventId**。任一条不成立：

- owner 不 active / 已关闭 / 身份不符 → 既有 `RpcError`（`stale_order` / `bad_assignment` / `unsupported_capability`），发送端保留义务。
- 暂存满、收件箱满、依赖缺失 → `state:"deferred"`，**不谎称 applied**，发送端保留义务。
- 相同内容的持久重复 → `state:"applied"` 且 `applied` 与首次**逐字节相同的原 ID**，不追加第二份、不重新调度。

### 4.2 待交接行的精确身份（不加列）

`RecipientAssignmentRecord` 已 `extends OrderAssignment` 并整条存进 `record_json`。本片在写入时于该 JSON 内**追加可选字段** `assignmentEventId`、`creationEventId`、`ownerHostId`、`sourceHostId`、`generation`。表结构与列不变；旧行缺这些字段时按「不可判定」处理，不当作已应用。

`putRecipientAssignment` 现有语义正好可用：`isDeepStrictEqual` 冲突检测 + `BEGIN IMMEDIATE` 内复查 + 5000 上限 + 过期回收与时钟回拨栅栏。**不改这些语义。**

### 4.3 重启后重新驱动交接（本片的真正缺口）

接收端是**镜像 Order**（`order.from.host !== this.host`），`recover()` 现在直接 `continue`。本片增加一条窄路径：

启动恢复末尾，按 `recipient_assignments` 中**未过期、且本 Host 为 `targetHostId`** 的行，逐条判断：

- 该行有精确 `assignmentEventId`，且本机 journal 中存在同 ID 的完整 assignment 帧 → 该项**已持久接收但可能尚未交接**。
- 若本机 journal 已有该 assignment 的 `order.delivered`（`findDelivery`，同 agentId/assignmentId）→ 已交接过，**不重新调度**，只等 Agent 侧按 `isClaimed` 决定。
- 否则 → 在该 Agent 重新注册（`durableAssignments === true`）后重新 `notifyLocal`，**用同一 assignmentId**。

重新调度只由**Agent 注册**与**握手完成**触发，不由启动定时器盲发。`acceptRecipientAssignment` 的 `active` 判定继续向 owner 核（`remoteAssignmentStatus`），owner 不可达时返回 `assignment_pending`，Agent 侧 `acceptQueuedAssignment` 已有 100 ms 退避重试。

**待交接、Agent 收据、持久领取（`queue.claim`）、实际执行是四个独立事实，分别取证，任一不能代替另一个。**

## 5. 握手门控

- **Root 侧**：`host/ready` 只表示子端连上，早于子端 `registry/sync`。重投触发点必须是「`child.meta.hostReady` 为真 **且** 已收到该 Host 的 `registry/sync`（目标 Agent 已在 Root registry 中且非 offline）」，沿用 `performStrictTransfer` 既有的 `hostReady` + feature 检查，再加 registry 就绪。
- **子侧**：`dialRoot` 中 `await peer.request("registry/sync", …)` 完成之后才允许重投/重交接（现有 `flushBackfill` 已在该点之后）。
- 不支持 `assignment-relay-v1` 的目标：`unsupported_capability` **拒绝**，不降级到 compat `orderRelay`。现有 `strict_relay_required` 拒绝保持不变。
- 具备旧 strict 能力的现有夹具（`strict-assignment-relay.test.ts` 全部用例）必须原样继续通过。

## 6. 验收：一次真实链路，两端真实重启

新增 `tests/k1b-root-child-tls.test.ts`（进程组，加入 `vitest.config.ts` 的 `PROCESS_TESTS`），复用 `helpers.ts` 的 `startDaemon`/`waitFor`/`untilClosed` 与 `tls-helpers.ts` 的 `enrollTestChild`。**不复用 `startEnrolledChild` 做重启**——它每次重新 enroll；重启必须同 Home、同端口、同证书，参照 `direct-links.test.ts` 的 `restartableRoot` 与 `tls-join.test.ts` 的同 Home 重启写法。

### 6.1 主用例（一条 Order，一个 assignmentId，一次执行）

1. Root（TLS，`assignmentRelayFixture: true`）＋ enrolled 子（同 flag），各自全新 Home。子上注册带 `managedAgentResumeStore` 的 worker，**worker 跑在独立子进程**（`fork`，参照 `tests/fixtures/receipt-agent.mjs`），执行次数由 IPC 消息计数，不用内存变量。
2. Root 上 `customer.ask({to: worker})`。在 `commitAssignment` 的写前预留点设 IPC 屏障，确认后 **SIGKILL Root**；新进程同 Home 同端口起，断言义务可重开、`state` 与 kill 前一致、原 `assignmentId`/`eventId` 未变。
3. 恢复后让链路走通到「接收端已 `putRecipientAssignment`、`applied` 尚未回到 Root」这一点：在子的 `assignmentRelay` handler 返回前设屏障，**此时 SIGKILL Root**（真实丢失应用 ACK，不是 mock 抛错）。
4. 断言此刻：子 journal 有且仅有一份 creation+assignment；`recipient_assignments` 有且仅有一行；worker 执行计数 **0**；`queue.list()` 长度 1 且 `isClaimed` 为 false。
5. **SIGKILL 子 Host**，同 Home 同端口重启（证书、`rootHostId`、`caFingerprint` 不变）。worker 进程也重启，同 resume 文件。
6. Root 亦重启完成。等握手门控满足后，断言：Root 用**同一 assignmentId** 重投；子返回 `state:"applied"` 且 `applied` 与首次原 ID 完全相同；子 journal **不增加**第二份；`recipient_assignments` 仍 1 行；`order.delivered` 恰好 1 条。
7. worker 交接后 `markDispatched()` → `queue.claim` → ack → reply。断言 **执行计数恰好 1**，Order 正常关闭。
8. 再触发一次同 ID 重投（Root 侧重发），断言执行计数仍为 1、journal 字节不变。

### 6.2 负对照与边界（各自独立断言）

| 场景 | 必须观察到 |
| --- | --- |
| 写前预留失败 / 超预算 | 无 `order.assigned`、无私有 payload 写入、执行 0；既有义务仍可裁决 |
| 部分帧（缺 LF） | `unknown`；不发送；journal 字节不变 |
| 同名换 inode | `unknown`；不发送 |
| scope 不符（错来源 / 错目标 / 错代际） | `unknown` 且 `readBytes === 0` |
| 篡改 kv 中的目标 | 判定失败，不发送 |
| 错误来源 Host 发同一 assignment | `bad_assignment`，不入日志、不建待交接行 |
| 收件箱满 | `deferred`（不是 applied），发送端保留义务；**无关 Thread 仍能推进并关闭** |
| Order 已关闭后重投 | `stale_order`，不恢复执行 |
| 目标不支持 strict | `unsupported_capability`，不降级 |
| 去掉 §4.3 的重驱动 | 至少一个用例出现「已入队但永不交接」（证明测试有效） |

### 6.3 有界夹具预算（可核对的计数，不是时间断言）

- Home：2 个 `mkdtemp`，测试结束删除；不碰 live Home。
- 进程：Root 与子各至多 3 次启动（初始 + 两次重启），worker 至多 2 次；用 `fork`，`stdio` 继承 stderr。
- 条数：主用例 1 条 Order、1 条 assignment；负对照另计，单文件总 assignment 数 ≤ 12。
- 见证读取：沿用 `journal-witness` 的 64 KiB 固定缓冲；断言 `peakReadBufferBytes <= 65536`，且资格判定的 `readBytes` 与前驱+本帧字节同阶，**不随无关历史增长**（用一个无关前缀对照臂证明）。
- 收件箱：沿用 5000 上限；满额臂用直接插行制造，不在生产路径加开关。
- 正文：主用例小正文；另跑一条 ≥ 64 KiB 的正文验证跨块边界，**不做 16 MiB 臂**（B 已覆盖）。
- 时间：`testTimeout` 45 s，`ackTimeoutMs` 放宽到 2000–8000（参照 `strict-assignment-relay` 与 `host-notification-gap`），失败信息带 journal 事件类型序列。

## 7. 若全语义在一片内不可行：更小的真实网络实验

按优先级排列，每个都**独立可交、独立记账**，不得把任一个的通过说成 C 过门。

**E1（最小，优先）：接收端应用确认的真实语义。** 只做 §4.1 + §4.2：`assignmentRelay` 返回 `applied`/`deferred`，重复返回原 ID。真实 Root→子 TLS，无重启。证明「应答由持久事实决定」和「同 ID 重复不追加第二份」。**阻塞点：** 发送端仍无写前预留，重启后仍找不回未交付帧 → C 未过门。

**E2：接收端重启后的重交接。** 在 E1 之上做 §4.3，只重启**接收端**（发送端不重启）。证明已入队未交接项能被重新调度、执行恰好一次。**阻塞点：** 发送端重启后义务不可恢复（`recover()` 普通 `pending` 只 `armAck`），丢失 ACK 与发送端重启的组合仍未证明。

**E3：发送端写前预留接入真实路径。** 只做 §3，隔离 Home 内的真实 `commitAssignment`，配合已有的单槽见证测试。**阻塞点：** 无真实接收端确认时，`applied` 无法核对，释放条件只能停在「已发送」而非「已应用」——这正是被撤回接线的失败点，**不得据此宣布通过**。

**E4（若 E1–E3 均受阻）：纯观测实验。** 真实 Root→子 TLS，在 `assignmentRelay` handler 与 `notifyLocal` 各设可观察屏障，记录：帧到达、`recipient_assignments` 落行、`order.delivered`、`queue.claim`、worker 执行五个时刻的先后与持久性，并在每个点后各做一次真实重启，如实记录哪些状态丢失。**产出是缺口证据，不是修复。**

**已知的精确阻塞点（供评审判断可行性）：**

1. `recover()` 对普通 `pending` assignment 只 `armAck`，不 `dispatch`；`resumeReplacementDispatch` 的重驱动只覆盖 replacement。发送端重启后的重投需要新路径，且必须受 §5 握手门控约束。
2. `recover()` 对镜像 Order 直接 `continue`，接收端完全没有恢复入口；§4.3 是新代码，不是复用。
3. `recordRelayProof` 用 `findLastEvent` 逆扫全 journal 判重，与 B 的有界见证不同源。本片接受它作为**现状**并在预算里计量，但**不能声称它是有界收件证明**。
4. kv 单键存储无条数索引，满额判定需扫描；本片以 ≤12 条夹具回避，生产容量未证明。
5. `assignmentRelay` 加返回字段对旧 peer 是**加字段**（旧发送端忽略），但旧接收端不会返回 `applied` → 新发送端必须把「缺 `applied`」当作**未确认**保留义务，不得当作成功。此兼容分支必须单独测。

## 8. 证据边界

全部用独占临时 Home；不碰 live Home、不跑真实模型、不迁移数据、不发布、不改生产 schema 或开关。`SIGKILL` 只证明进程边界，不证明设备断电。本片即使全绿，**C 整体仍未过门**：Root 写前下游义务与上游确认分离、子→Root、离线直连、明文代际都还在后面。真实创建/续单接线继续以 C、D 同时过门为前提。

台账建议：#319 保持开放，记「Root→子 TLS 单条 assignment 的接收端持久进度、丢失 ACK 与两端重启」这一格的实证与其精确边界；#321、#323 无新关闭证据。

## 9. 独立审查后的实施门（先于任何接线）

第二轮独立审查（对本文当前版本）裁定以下各点必须在 plan 中逐条落实，否则不实现：

1. **单一写路径与 EOF 策略（P0）**：`writeRecordedEvent` 现走同步 `appendEvent`（其 assignment 冲突扫描在 B 之外）。预留后直接再调旧路径会二次追加；整体替换又丢冲突检查。实施必须在同一持久边界共享冲突与资格检查、只追加一次准备字节，并把 B 的判定与字节范围喂回既有投影/发布。`confirmAssignmentAppend` 留在旧路径。准备→预留→追加→结算全程持 Home 租约与 Thread 写者栅栏。**B 要求见证帧处 EOF**：同 Thread 后续合法事件（receipt、close）会让 complete 帧在重放时判 unknown。未决预留保留精确 EOF 检查；结算后改用有界的、容忍后缀的安装范围核验。加一个「合法后续帧」的重放对照。
2. **恢复先于旧启动动作设栅栏（P0）**：`repairInterruptedCancellations` 与 `recover()` 的宽容读会把缺 LF 的完整 JSON 尾行装进 tracking，`armAck`/`deliverStrict` 可能在重放前终结授权。持久义务必须在修复、入站与恢复之前装载并裁决；受保护投递（含首发）走同一 outbox 路径；传输错误与 Agent ACK 失败分开；重投只在 owner 恢复完成且链路已认证、registry 已同步后。重开精确私有 Order 并按见证 reference 核 hash。kv 需要补有界列出/删除操作。
3. **journal 先、入队后（P0）**：入队必须在 `recordRelayProof` 之后（两帧已 LF 完整在本机 journal）；`findLastEvent` 接受无 LF 的可解析尾行，遇此尾行必须 deferred，防旧追加补封后重复。`notifyLocal` 内第二次 `putRecipientAssignment` 用旧形状 deep-compare 会与新 JSON 字段冲突——统一一条规范入队路径，保留 `receivedAt`，交接消费该行。待交接、收据、claim、执行四事实分立。
4. **协商与精确应答（P1）**：`assignment-relay-v1` 只承诺旧 `{accepted, assignmentId}`。缺 `applied` 当未确认保护了删除，但旧 strict 接收端仍会执行正文——preflight 必须显式返回 durable-ACK 支持并在每次连接重验；新接收语义只对本片已认证 Root uplink 开放。`deferred` 不带 `applied`。**已关闭重投**：精确既有持久应用＋匹配关闭 → 返回原 ACK 不交接（或单独的已认证终态退役结果），不得 `stale_order` 卡死槽位。
5. **进程用例可行性（P1）**：需要新的 fork 型 daemon 夹具与显式屏障（预留后、complete 追加后推进/发送前、收件箱提交后 ACK 前）。「预留后未写即杀 Root」与「正重启」分臂——unwritten 规则禁止前者沿原预留续写。交接前恢复用例须按住子的 `orderDeliver`、验证 Agent 队列为空、并抑制发送端重投但保留 `assignment/status`，否则重复 RPC 掩盖恢复扫描失效。receipt-agent 夹具需扩展为分别观察 claim 与执行。
6. **持久数据代际（P1）**：每次启动生成的 epoch 会破坏恢复；`homeId` 是路径摘要，原地重建 Home 不变。本片若沿用则明说是「夹具路径绑定」，或改为每数据 Home 初始化一次的持久代际（独立于 TLS hostId）。收件行 `generation` 字段指谁的数据store须写明；冻结的 relay 请求不带发送端代际。

## 10. 第三轮独立审查后的修订（先于 plan）

1. **主用例 kill 序列（P0）**：§6.1 步骤 2 在写前预留点杀 Root 得到 `unwritten`，而 §3.2 禁止沿原预留续写、`recover()` 只从已 journal 的 assignment 重建——步骤 3/6 的「同一 assignmentId 重投」按本文规则不可达。修订：kill #1 移到**见证追加 complete 之后、发送之前**（写前 crash 已由隔离见证覆盖）；「预留后未写」作为独立负臂，断言不续写、不新建。
2. **重驱动有效性（P0）**：worker 持久队列在重连时本就会重放（SDK `acceptQueuedAssignment`），§6.1 的 kill 点在 `peer.notify(orderDeliver)` 之后，队列已持有该项——全绿可能只证明既有 Agent 重放。必须加一个 **putRecipientAssignment 之后、peer.notify 之前**的 kill 臂（或同窗口杀 worker），制造「行在、队列项不在」状态，§4.3 的 Host 重驱动才是被证明的对象；§6.2 的去除重驱动对照才有意义。
3. **进程夹具（P0）**：`startDaemon` 在测试进程内跑 daemon，SIGKILL 会杀 runner；`restartableRoot` 是优雅停启。需要 spawned-daemon 夹具（参照 `daemon-writer-lease.test.ts` 的 spawn+SIGKILL+租约接管）＋预分配端口＋IPC 屏障；屏障挂在既有 `assignmentRelayFixture` 门控下并写明。步骤 8 的「Root 重发」需要夹具专用 replay 命令（义务已删、daemon 在进程外）。
4. **kv 义务存储（P1）**：(a) 发现——`unwritten`/`unknown` 义务的 ID 只存在于 kv 键，重启需要前缀扫描或索引键，写明枚举机制；(b) 释放——除 applied 外须有终态/截止释放规则，否则旧接收端或已回复关闭后 kv 单调增长；(c) 原子性——`setKv` 是裸 upsert，`prepareAssignmentWitness` 异步化后两个预留可在预算检查与写入之间交错；需要 `BEGIN IMMEDIATE` 复查（照 `recipient_assignments`）＋await 后重跑 commit 守卫；(d) `homeId` 不是「单调代际」，改称路径绑定。
5. **applied 语义精度（P1）**：`recordRelayProof` 按 eventId 去重后返回的是**经磁盘核验的发送端 ID**（verified echo），措辞不得过称独立 ID。「暂存满→deferred」只对 daemon 5000 行收件箱可实现；Agent 队列满发生在 worker 进程、handler 看不见，仍会 applied——四事实模型下写明。`notifyLocal` 在 `canDeliverLocal` 为假或非 durable 时静默返回，新代码必须显式映射为 deferred/error。**错误分类**：`deliverStrict` 现在任何错误都 `relayFailure`；须区分可重试 {timeout, closed, assignment_pending, assignment_unavailable, 未就绪的 unsupported} 与终态 {stale_order, bad_assignment, preflight 即缺能力}，否则重启窗口在重驱动前就失败。「readBytes 不随无关历史增长」只约束发送端见证；接收端 `findLastEvent` 创建去重在每次重复重试时近全 journal，如实计量。
6. **重驱动细节（P1）**：重通知的记录必须从**存储行的 body/history** 重建（relay 的 order 是 forTarget 裁剪过的，journal 创建帧是完整 order；从 journal 重建会让 deep-compare 每次合法重驱动都 conflict）。`findDelivery` 只滤 agentId 不滤 assignmentId，§4.3 的比较须显式加 assignmentId。receipt-agent.mjs 从不调 `markDispatched`，新 worker 夹具须补（参照 `intake-recovery.test.ts`）。
7. **E3 独立不可上线**：无 E1 时义务永不释放（隔离夹具里 retain-forever），E3 代码不得单独进真实路径。