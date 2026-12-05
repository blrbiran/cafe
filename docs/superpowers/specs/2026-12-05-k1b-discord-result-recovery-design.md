# K1b D 前置：Discord 保留已定位的原单

**已独立审查，按反馈收窄。** 承接 [D 的消费端验收](2026-12-05-k1b-prerequisite-proof-design.md#独立审查后的-bd-实施门)。本片解决已有 Thread/Order ID 时 Connector 的可恢复性。持久请求键、响应在获知 ID 前丢失、附件请求指纹和跨 Host 接线由后续 D 完成。

## 当前故障

`sendAndFollow` 先记录 `sent`，但后续 SSE 断线或 Discord 发送失败统一走 `markFailed`。`recover()` 只处理 `status=sent`；已知 ID 的失败记录因此被跳过，平台重投可能重新发单。`followAndSend` 只看到 SSE EOF 也会调用 `markDelivered`，即使原 Order 仍开着。启动时 `recover()` 还早于 Discord login，恢复要发已关闭的回复时真实适配器可能尚不能 fetch channel。见 [Discord 发送与恢复](../../../packages/connector/src/discord-core.ts#L213) 和 [Outbox](../../../packages/connector/src/state.ts#L176)。

## 合同

- 已知 Thread/Order ID 就先持久写 `sent`，再更新 channel Thread 映射或追结果。后续失败保留可重开的原 ID，重连或重启沿用它以及原 Discord nonce。没有两个 ID 的旧记录仍需等待 D 的服务端裁决，不能凭平台重投推断未提交。
- 对已知两个 ID、被先前版本标成 `failed` 的持久旧行也按可恢复发送处理。恢复和重复平台消息共享 exact Order 判断，不重新调用 `/api/orders`。回复流须观察到该 Order 的真实或既有 replacement 合成关闭才算追完；提早 EOF 保留待追状态和诊断。原单已关闭但没有 final 的既有反馈保持。
- Discord ready 后后台启动追读。实际适配器冷启动时需要从 Discord 取回已审核的原 channel；cache miss 验证频道可发送，检查当前频道、guild/DM 范围，恢复仍重查用户限制。取不到或者用途不符时保留待追和诊断。尚不承诺 gateway resume 自动恢复；同一 eventId 的重投和启动追读共享一次本地执行，包括首次请求。
- 追读需要同一 Order 的起点及终止证据，否则不确认已交付。当前 SSE 普通追读只带最近一页，可能有合成关闭但缺开头和回复；此时停止发送并保留待追。精确且有界的长历史结果回补仍待查询路径提供；不能拿现有 `/result` 的不同 late-final 语义直接替换 reply 流。
- 若原 ID 写盘失败，不把内存对象当写盘成功，保留原本未裁决的行。永久丢失尚未落盘的 ID 仍需要完整 D 才能自动裁决。
- 附件下载或上传失败且尚未调用 `/api/orders` 时，不留下未决预约，让平台重投可以安全重试。准备成功后，先持久化预约再发 POST；之后的异常按结果不明保留，不能自动重发。恢复最多并开四条结果流，每流有 10 秒读取窗口。窗口耗尽保留原行，15 秒后再次追读；一个开放 Order 不阻塞其它行。

## 验收

使用真实本地 Cafe daemon 与关闭过的真 Order，假的 Discord 平台在首次 send 时抛错。用同一个 scratch Connector state 重启，平台断言已经 ready 后才允许发送。观察原 Thread/Order ID、固定 nonce、仅一次 `/api/orders` 或一次 `order.created`。覆盖提前 EOF、旧的 `failed` 加双 ID、重复平台消息和恢复的同事件重叠。平台 mock 不连接外部 Discord，也不运行真实模型。此片只给后续 D 消费契约提供已验证边界。
