# K1b C Root→子 TLS 真实链路（夹具门控）

本设计承接[持久发送义务](2026-12-06-k1b-c-assignment-delivery-obligation-design.md)的验收次序第 2 步：只做 Root→子 Host 的 TLS strict 链路，在隔离临时 Home 中证明源端可发送证明、收件端持久待交接、丢 ACK 重投与两端重启。路线 A 不变，JSONL 仍是权威。全部接线由既有 `assignmentRelayFixture` 门控；默认关闭时行为与今天完全一致。不重放已撤回的 `673a764` 接线（其发送端重启后未清空原待发项、缺持久可发送证明与收件恢复）；只保留其「预留先于首字节」的形状，判定一律走 B 见证。

## 与既有隔离证据的衔接

已证明（`tests/k1b-strict-witness.test.ts` + `k1b-assignment-obligation-child.ts`）：单槽义务在首字节前落盘，SIGKILL 后按 (sourceHostId, targetHostId, generation) 只读裁决 unwritten/unknown/eligible，帧字节、inode、LF、代际全部核对。本片把同一形状接到真实 `commitAssignment`：

- **源端（Root）**：`commitAssignment` 构造出确切 envelope 后、`writeRecordedEvent` 之前，把 `(assignmentId, targetHostId, targetAgentId, threadId, orderId, eventId, witness, payloadJson)` 落入 fixture 门控的 `outbound_deliveries` 表（复用撤回提交的表形状，但 witness 字段存 B 的完整证据而非裸 offset）。表满在首字节前拒绝（`targetFailed`），不追加。追加改走 `appendWitnessedFrame`，`complete` 后行推进为 `sendable`；`unwritten`/`unknown` 保留原处置。
- **可发送证明**：重启后 `flushOutboundDeliveries()` 对每行先 `inspectJournalWitness`：只有 `complete` 且 scope（源 Host、目标 Host、代际=本机 hostId+启动代）匹配才重投；`unwritten` 交回普通恢复裁决；`unknown` 停在受影响范围，保留原 ID 与额度，不重投不新建。
- **收件端（子 Host）**：`assignment/relay` 的 strict 处理在 `recordRelayProof` 之后、`performStrictTransfer` 之前，以 assignmentId 幂等落入既有 `recipient_assignments`（该表已存在且有容量控制）；首次插入才调度交接，重复请求返回同一 `applied` 列表（原 creation/assignment 两个 eventId），journal 与执行次数不增。已入队未交接的行在重启后由本地恢复重新调度（`recover()` 之后、`finishOrderRecovery()` 之前扫描该表），按原 assignment 去重。

## 发送与确认

- 发送用既有 `assignment/relay` 请求-响应（不新增方法）：响应即应用级确认，含 `applied: [creationEventId, assignmentEventId]`。只有两个 ID 都确认才删除源端义务行；超时/断线/拒绝保留行，等待下一次 flush。
- flush 触发点：子 Host `registry/sync` 完成（`host/ready` 早于 uplink，不能用作触发）、重连成功、以及既有重试定时器。预算：条数 ≤ 表上限（5000）、单帧 ≤ B 的 128 MiB、在途并发 ≤ 4；饱和时控制帧与无关 Thread 不受阻。
- 关闭后重投：收件端读到匹配的持久关闭证据时返回 `applied`（原 ID）但不交接、不执行；源端据此清义务。

## 验收（真实进程、真实 TLS）

1. Root+子 各为独立进程（沿用 `startEnrolledChild` 的 TLS 夹具），durable worker 在子端。正常单：义务行在追加前存在、追加后 `sendable`、确认后删除；worker 恰好执行 1 次。
2. 丢 ACK：在子端 `recordRelayProof` 完成后、响应发送前杀掉子进程（IPC 屏障）；Root 义务保留；子重启后重投同一帧，收件表仍 1 行、journal 该 assignment 仍 1 帧、执行计数 1。
3. 收件方在首次交接前中断：子端已入队未交接时 SIGKILL；重启后从收件表重新调度，原 ID 送达，执行 1 次。
4. 源端重启：Root 在追加后、确认前 SIGKILL；新进程 flush 只重投 `complete` 行；`unwritten`/`unknown` 负对照不重投。
5. 满载：表满时新 assignment 在首字节前被拒，既有义务仍可裁决与推进。
6. 门控关闭回归：strict 能力不广告、无新表、compat 路径不变（既有 `strict-assignment-relay.test.ts` 全部保持通过）。

子→Root、离线直连、明文 compat 与替换批次预留不在本片；它们各自沿用同一义务形状另行验收。
