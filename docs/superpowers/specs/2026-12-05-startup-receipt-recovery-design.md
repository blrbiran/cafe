# 启动恢复期间的持久收件

本片守住 [K1b 恢复栅栏](2026-12-05-k1b-daemon-intake-recovery-design.md#第一片恢复就绪与隔离)的一项独立承诺。独立审阅后将本地收件与 Host owner 状态分开。真实 daemon 已监听而 `recover()` 未运行时，当前 owner tracking 未建立。合法本地 durable Agent 此时重连，`order/receive` 可能把未恢复映射成 `{ active: false }`，SDK 会立即忘记持久队列。相同的远端 owner 状态判断另行验证。

## 选择和边界

复用现有 `recoveringOrders` 及 `assignment_pending`。在 recipient 验证当前注册 Agent、durable 能力和准确 receipt tuple 后，先按本 Thread 的精确 Order 确认它是本 Host 发起的，再在已恢复的本地 tracking 判断之前拦截启动中的请求。另一 Host 发起的 Order 由该 owner 判定，本机 supervisor 恢复或 `recover()` 期间不得推迟它。已有合法本地持久 assignment 等待启动恢复；不匹配 assignment、Order、Thread、Agent 的输入沿用既有拒绝，不能读取或确认合法队列。现有 SDK 仅对暂不可用类错误重试，在同一连接及 deadline 内等到可以核验；到期或断线不在这里引入新调度。`finishOrderRecovery()` 后由原检查判断 active 或 inactive，保留过期、取消和真正已经关闭的结果。不在启动窗口写 receipt、`order.delivered` 或唤起运行时。

Host `assignment/status` 另走独立验收。只在确认本 Host 是 owner、即将用本地 tracking 判断时暂缓，Root 对已经确认的远端 owner 维持原转发。该查询也在首次 relay 路径使用，整机挡住查询会影响无应答的兼容转发和 strict relay 的失败处理。拒绝不完整的 ID 和无效 deadline，保留已有 Host 绑定规则和 plaintext/TLS 路径。实际启动窗口的三 Host 用例用 plaintext 链路，覆盖远端 owner 转发、首次中继、durable 队列原样保留和单次执行；另一 child 不能靠填 `targetHostId` 取得活动状态。TLS 路径跑既有回归，不等同于 TLS 下的同一启动窗口证明。

备选延迟所有注册需连带改握手、Supervisor 和客户端错误处理。仅在客户端遇到 `active: false` 时延迟丢弃会把已证实的终态也延迟。选服务端暂不可用，注册仍走现有路径；已恢复的 `activeOrders` 统计、ACK、claim、Host 复制、入站、replay、计时器、TUI 接管和局部 unknown 均另有边界。本片不含新增见证、JSONL/SQLite 写入顺序或协议字段；利用旧恢复的既有生命周期，不扩展为第二状态机。

## 验收

- 复用 `tests/order-recovery-readiness.test.ts` 的 Supervisor restore 屏障和真实回环 listener。第一次启动用 `managedAgentResumeStore` 接单并 ACK，未 claim；关闭两进程后用同 home 重开。在 listener 已开、尚未恢复时用同一 Agent ID 和持久队列重连。真实 `order/receive` 已处理、对已验证 tuple 返回 `assignment_pending`，队列仍能在客户端存储读取且没有 execute/claim。故障对照旧代码返回 inactive 会让断言失败。释放屏障后同一连接接到同一 Order，最终真实回复只一条。用协议错误观察或受控屏障确认已经发生过收件 RPC，不能只在等待窗口检查没有开始。
- 测启动期间不匹配 tuple 仍 inactive，恢复后原终态非活跃；匹配活动 tuple 可成功。启动屏障内对持久回执表读取一次，证明等待期间没有新增 `order.delivered` 或 receipt 时间戳。另起 Root 和 child：child 发起的 Order 在 Root 恢复期间必须立即收到回执并执行，不能被本机 `recoveringOrders` 挡住。测试时限随 `CAFE_TEST_TIME_SCALE` 缩放，并对启动失败单独清理，避免掩盖断言错误。
- 测启动期间不匹配 tuple 仍 inactive，恢复后原终态非活跃；匹配活动 tuple 可成功。owner `assignment/status` 至少在已存在的真实 Host/Peer 测试入口验证同一过渡错误和放行后的原有结果。有传输限制时先把本地 receipt 与远端状态分为两项独立验收，不能依据本地结果声称远端重连完成。
- 运行现有启动、收件重启、Root/直连交付测试。无真实 home、模型、生产迁移或物理中断。