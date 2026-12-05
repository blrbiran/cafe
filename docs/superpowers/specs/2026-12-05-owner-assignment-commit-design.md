# Cafe K1a：普通派单的提交边界

状态：独立审查后修订。承接 [#319 路线 A](2026-12-05-cafe-kernel-consolidation-design.md) 和 [#321 提交条件](2026-12-04-event-commit-seam-design.md)。本片只处理本机 owner 为已创建的 Order 追加普通 `order.assigned`（含澄清答案首次派单）。JSONL 仍是权威。内嵌于 `order.replaced` 的 assignment、创建、取消、全局重派就绪及 SQLite 候选分别做；本片不是完整 K1 或 #321。

## 取舍

现在 `commitAssignment` 先建 ACK timer、写私有内容，再调用即使略过也返回 envelope 的 `emitEvent`。严格链路还会跨异步预检，可能使用过时的目标和正文。只包一层私有写入无法解决；一次重写所有命令又会连带改动创建、替换、取消和恢复。采用逐命令收窄：保留且复用旧 writer，令首条生产命令消费实际的追加结果。不增加第二条生产写入路径或通用 EventLog。

## 命令与提交

1. **准备。** `dispatch` 按原调度标记 pending，再构造只含精确 `(threadId, orderId, creationEventId)`、不可变 assignment reference、canonical target Order 的变更集。构造本身不写 DB、不追加、不发布、不建 ACK timer；不调用会写私有资料的 replacement-only `prepareAssignment`。预检仍只发原本的无正文请求。
2. **重验。** 预检结束后（兼容臂无 `await`），在同步写入段检查同一活跃本机 tracking/creation、同一 pending target、尚无已提交或不确定 assignment、持久 Thread 行仍是同一 Order。已有的 close 检查和单 writer 下的 known-open 快路保留。过期走现有 deadline 路径；严格臂重验当前 Host 绑定与从当前 `forTarget` 得出的正文/可见历史 hash 和拟用 deadline，冲突不写，按现有失败路径推进仍活跃目标。在线/离队路由策略不在此重跑；真实发送仍验链路。可在 `recover()` 内使用已经加载 creation 和 assignment 的本机 tracking，不以全局新单就绪门阻塞恢复处理。其余 delivery/reconnect 门属于 #323。成功路径不加 `readEvents`、`getOrderAssignment` 或新的尾扫；原 append 内的冲突检查仍全扫。
3. **追加。** 生成一次本机 envelope，写同 ID 的私有资料，然后进入既有本地记录逻辑。将记录和消费结果分离：因停机/重复/关闭略过、因缺依赖暂存、仅实时、已追加应可区分；保留旧路径无 meta 时的实时兼容行为，但它同样不是追加证据。生产旧调用者保持原顺序，heartbeat 仍不追加，`seen` 的追加前/后时机不动。普通派单只消费已追加结果；已有的 best-effort FTS、延迟 meta 等不升级成新的同步持久门槛。变更集与结果不带文件名或偏移；物理取证仅在 legacy writer 和 Store 内部。
4. **应用、发布、投递。** 先按本次真实 envelope 装入 canonical assignment，再走既有发布、`track`、待依赖重放顺序，然后重查同一活跃 tracking、当前目标仍 pending、已装入 assignment 仍是原 ID，才启动 ACK timer、发给 worker。重放一个已验证的 `order.dispatch-failed` 可以在返回投递前淘汰目标，不得越过它（远程兼容臂也适用）。发布链抛错不立即投递或重发已部分发布的帧；原重放进度行为不变。已有 assignment 的重试继续用原 ID，先验私有 payload，后启动 ACK timer。澄清的既有答案重试 timer 保留；本片声明的是不为未确认追加启动新的 ACK timer。

## JSONL 异常的三种结果

旧 writer 在追加前已知 journal 大小。在赋给这条命令的尝试结果中，只用 Store 在调用异常时检查这次追加范围：长度没增长 → 这次未追加；原偏移后一条以换行结束、精确等于本次 envelope 的记录（前面允许旧 torn tail 的分隔换行）→ 已追加；长度/读取异常、尾部不完整或不符合 → 未知。限读本次记录的字节数和一个分隔字节，不增加成功路径扫描；不用普通的容错 JSONL 解析来证明未写。追加返回后，后续异常按已追加处理。

- **确认未追加：** 原错误保留。私有孤行可能存在，不当作派单凭证。确定未写才允许沿既有失败/重试逻辑推进；澄清和原来一样可用同一答案 Order 重试。
- **确认已追加：** 恢复原 canonical assignment ID 到 tracking，并以同一 event ID 去重，不启动新 ACK timer、不在本次异常路径做首次投递。兼容臂传回原错误；严格臂不把这种异常当成可盲目改派的失败。成功发布只表示本地发布序列完成，不表示任何订阅者已收到。现有重试继续用原 ID；本片不建立新的持久重试队列。
- **未知：** 保留原错误，在该活跃 tracking 上阻止此目标自行生成新的 assignment；记录可诊断的错误，不以缺少可解析事件推断可重派。此保险只覆盖当前跟踪实例；重启后的撕裂尾识别、孤行处理、跨命令幂等与自动恢复须在 #321/#323 过门。

JSONL、私有 payload、meta 与外部投递不是同一事务；追加不是 `fsync`，故障注入不是断电证明。

## 验收

- 真实 daemon、WS caller/worker：一单一份 assignment，先有 journal 与私有 payload，再发布，再 ACK timer 和 worker 投递；公共记录不含私有内容。保留原 receipt/ACK/claim/execution 轨迹。
- 可控 strict preflight：停在等待中，变更目标 Host 或关单，再放行。无新私有写、assignment、通知或 timer。可放行正控制；真网络仍由现有 TLS/直连测试验证。
- 故障注入：append 前、完整 append 后、部分/无法确证的 append，分别独立观察原始 journal、私有数据、发布、timer、投递及二次派单。完整追加沿用原 ID；未知不新建；澄清的既有确定未写重试照常。加一条同步消费改变目标状态的负控制，证明不会投递已失败/已关闭目标。
- 复跑真实 strict relay、原始 Order/澄清/取消/恢复、heartbeat 与全量；根/Web 类型检查、离线路由、隔离包验证。代码评审确认原 writer 校验与发布顺序、无新增成功路径全历史扫描。无 live home、外部台账、生产迁移、宏观性能声明或被拒绝的实验分支。
