# Cafe v20 跨包协议契约

#319 · Round 108。保持协议 7、schema 12 及所有线上字符串。CLI/MCP 已共用报告宽限期。此片收敛编译器可以检查的跨端契约。

- 用现有 `Methods` 登记 `order/report`、`order/result`、`order/resume-results`、`order/cancel-exact`、`registry/sync`、`host/ready` 和 `host/bindings`。将已定位的成对发送与绑定替换为同一常量。用固定线值的测试保护改名前的兼容性，并沿用现有精确结果、恢复、授权和 Host 集成测试。动态 `Peer` 与第三方消费者保持可传未知字符串。单端或 UI 内部方法待查清消费者之后再登记，避免用全库正则猜测协议。
- 能力协商继续由 `version.ts` 的 `FEATURES` 与 `Feature` 权威定义。将自有入口的 `requireFeature` 与 client 私有检查收紧为 `Feature`。外部 wire 解码及公开 `supports` 继续容纳未来能力名。
- 机器分支中先收敛指派收件重试的三种错误（`assignment_pending`、`timeout`、`closed`），让抛出点与重试消费者复用协议常量。错误载荷及 `RpcError` 保持接受未知值。单纯提示错误和认证头字符串的批量替换暂缓，通用 helper 不能省去授权和传输分支。

也可把全部错误和方法都变成闭合联合，或为每个 RPC 建参数/结果完整类型映射。前者会把外部未知值收窄，后者需逐一确认版本与调用方。先用现有窄契约解决已证的两端漂移点，再按真实行为扩展。Connector 迟到报告仍需独立规格，持续跟踪报告与 final reply 的持久投递状态。
