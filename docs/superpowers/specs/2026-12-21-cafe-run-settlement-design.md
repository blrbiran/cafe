# Pi 和 OMP 的 Order 结算

Round 174 · #484、#494 · 独立评审后收窄的第一阶段

## 用户遇到的问题

同一次 worker 中断后，#484 的 Order 没有收尾文本，Cafe 把 headless 中止归因于反复弹出对话框，并在缺乏可见工作证据时写了 `started: true`。#494 有一句工具调用前的说明，Cafe 把它发成 final 并关闭为 `done`。现场记录确认了回执和 worker 的停止时间，`aborted` 在该次运行中的值仍待复验。

[`cafe.ts`](../../../packages/pi-extension/src/cafe.ts) 的 `finish()` 只在没有文本时处理 abort。`composeRunReply()` 假定最后一段传入文本是 final，`finalAssistantEnding()` 则把缺失的 `stopReason` 补成了 `stop`。shutdown 另有 decline 路径，既不检查在途显式提交，也把看到注入等同于确认开工。

## 方案选择

| 方案 | 收益和代价 |
| --- | --- |
| 单补 abort 判断 | 能挡住 Pi 明确报告的中止。工具调用后停住、OMP 快照只有历史，以及 shutdown 和显式提交竞争仍需要各自处理。 |
| 统一规范化证据和结算（已选） | 两个宿主提供各自的终止和作答证据。当前 Order 在一处决定 final、interim 或 decline。代码集中在扩展内，正常答复保持一次 RPC，沿用现有 Order、grant 和 drain。 |
| 由 Supervisor 传入 run ID 和停止原因 | 可在 Thread 展示精确的基础设施原因，代价是维护跨进程及重连关联，而且仍要验证 final。本阶段继续由 Supervisor 现有日志记录精确的对话框上限。 |

范围是 Pi/OMP 扩展和本地回归测试。协议 10、daemon、外部 issue 台账、任务 grant 与 #425 回收机制保持现状。协议和持久化里没有新增字段，也没有生命周期轮询。

## 什么证据可以发 final

- **Pi** 以 `agent_settled` 作为逻辑 run 终点，本机仓库的 1.5.2 类型和源码表明普通 `agent_end` 可能还有重试、压缩或继续。`aborted: true` 使本次 run 不产生隐式 final。`aborted: false` 还需当前运行段内已观察到的、属于本 Order 的终止助手消息。
- **OMP** 只在 `willContinue` 不是 `true` 时处理 `agent_end`。本机 18.17.0 源码向扩展传活动上下文快照，其中可能有历史，并会复制 `message_end` 的通知内容。正常结束需快照最后助手消息与当前运行段观察到的助手消息相符。身份相同，或宿主时间戳、结束原因及正文相符，才视为同条消息。仅快照中的历史文本不能生成 final。当前已观察的 `aborted`、`error` 仍可报告。证据缺失或矛盾时进入不确定结算。
- **共同规则**要求当前 Order 的同一条助手消息有明确的 `stopReason: "stop"`、非空正文且无工具调用。`toolUse`、`length`、未知原因、缺失原因和尾部工作未结束都不足以证明完成。每次真正 `agent_start` 重置当前段的结束证据，跨继续保留此前的进度文本。空助手消息同样更新尾部状态，避免回退到旧文本。保留真实 TUI 接手前已验证的 Order 答复，接手后的内容属于人类。其他 Thread 的 wake 内容不能完成当前 Order；仅展示的 digest 和 Supervisor steer 沿用既有归属规则。

在真实成功样本中，短答保持原样，`composeRunReply()` 继续保留此前有用的本 Order 文字并去重。正常空答用 `no answer produced`。模型错误保留 #347 的固定分类，原始错误仍留在运行时日志。

## 中断、显式提交和会话关闭

当前 `Working` 上的单个结算记录协调宿主终止与 shutdown。先开始的结算拥有决定权。结算先等待同一 `finalSubmission`。已确认或确认丢失的显式 final/defer 保持原结果或原来的待报告语义，明确拒绝才可评估隐式结果。取消或显式 `cafe_decline` 的既有结果优先。发请求前检查当前 Order 的取消状态，已在途写入由 daemon 仲裁。

中断、模型错误、结束证据不足及先取得结算权的 shutdown 都可以先保存一次有用的 `final: false`，再做 `unavailable` decline。对所有段落复用工具前导过滤、归属检查和显式进度去重，部分进度在现有 12,000 字符预算内。未收到 interim 回执时如实说明未确认。真实 headless abort 写通用的中断原因，shutdown 先到时可说明会话正在关闭。`DIALOG_STEER_TEXT` 和是否 headless 均不能证明上限触发。上限确实触发时，精确原因仍在 `RpcDialogCanceller` 的 Supervisor 日志中。

`started: false` 只用于仍排队或未消费注入。实质进度、已确认 interim 或属于该 Order 的成功工具报告支持 `started: true`。Pi 和 OMP 都能合成失败时的工具起止事件，单靠 `tool_execution_start`、失败结果或工具意图不能证明已动手，字段缺省。缺省表示未知。

shutdown 先禁止新 drain 和注入，等待已拥有决定权的结算，或先以会话关闭原因结算当前 Order，再关闭当前 client。已开始的显式提交和原有 grant 回收次序保留。关闭等待有一次短限时，断开后未完成的回调停止后续写入，余下由 daemon 的既有断线恢复接手。

## 验收与剩余验证

- 在 [`pi-extension-run-failure.test.ts`](../../../tests/pi-extension-run-failure.test.ts) 分宿主验证无正文 abort、带实质进度 abort、工具前导后停住、只有陈旧 OMP 快照、无结束原因和合成工具事件。均不出现错误的 final，成功工具报告或实质进度带 `started: true`，未知开工省略。有效短答、重试成功、长回执和 #347 固定错误仍通过。
- 使用 [`pi-extension.test.ts`](../../../tests/pi-extension.test.ts) 的临时 daemon 和 RPC 注入覆盖 shutdown 先到、显式提交确认丢失、其他 Thread wake、旧 Order 尚未消费和取消。原 foreign-wake 用例应按真实归属断言，且有用的本 Order 证据可作为 interim。保留 [`pi-extension-session.test.ts`](../../../tests/pi-extension-session.test.ts) 的 OMP 继续和 [`pi-extension-task-stop.test.ts`](../../../tests/pi-extension-task-stop.test.ts) 的 grant 回归。
- 复验真实 stop/restart 需要在隔离 Home 中让 Pi、OMP 各自记录末尾事件和 Thread。Pi 1.5.2 的 `AgentSessionRuntime.dispose()` 先 `await session.abort()`，再发 `session_shutdown`；若宿主先通知结算，扩展能防止错误 final，但尚不能预知即将关闭，仍可能尝试 drain。未发现支持的提前停机事件；普通 abort 仍应接下一单，不以新的进程信号监听或延时掩盖。OMP 的 `message_end` 与快照如果经不同脱敏而无法匹配，宁可保留进度并判为证据不足，待核实是否存在稳定消息 ID。缺失事件的强杀、跨进程精确归因和任意跨运行乱序仍由宿主契约或既有断线恢复决定。
