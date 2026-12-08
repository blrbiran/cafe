# Round 97 执行账本（#319 v13）

spec：[v13](../specs/2026-12-09-cafe-architecture-master-plan-v13-design.md)（§9 评审处置优先于 §3）。分支 `round-97`，每批一个提交，做完本地合并到 main 并推送。

## 批次（按评审后的顺序）

| # | 批次 | spec | 验收 | 状态 |
| --- | --- | --- | --- | --- |
| 0 | `taskReported` 按事件顺序 | handoff R96 待办 1 | 同毫秒前后两种顺序 + 精确 Order 标记；计划审计 | 完成 `8303ce7` |
| 1 | 测试：命令树进程内、起进程的测试进 process 组 | §3.8 | 快照逐字节相同；22.5 s → ~1.5 s | 完成 `898d5bd` |
| 2 | D4 Connector 用 `orderReplyView` | §1.5 | 失败测试先行 | 完成 `27c748a` |
| 3 | D6 Pi 重连后恢复所有等待 | §1.5 | 两个失败测试先行 | 完成 `287387f` |
| 4 | D1–D3 复制位置 + 活动驱动的位置比较 | §3.1 + §9 | 空闲、丢推送双向、TLS、D3 过滤、旧库迁移（均变异验证） | 完成 `aaa5649` |
| 5 | 一次编码 | §3.3 | `fanout-encode` 计数 | 完成 `a509365` |
| 6 | 心跳：不开组、不落 `lastActivityAt`（`liveActivityAt`） | §3.2 + §9#14 | 每单提交数不随心跳增加 | 完成 `2d3ad05` |
| 7 | 协议 3（收窄的删除清单）+ 统一结果形状 + SSE `id:` | §3.4 + §9#12/#13 | 全量；`capabilities` 改写 | 完成 `8d142ec`（host-auth 与 HTTP declines 保留） |
| 8 | 共享 `order-wait` 模块；CLI 续连（D5）；MCP/Connector 接入 | §3.6 | 表驱动契约测试 | 完成 `8f589df`、`4c17794` |
| 9 | `owner_delivery_data` 只存差异；participants 泄漏 | §3.7 + §9#16/#17 | `--pages-save` + compare；重启测试 | 完成 `3d1ab3f` |
| 10 | 测试整理：TLS 续期合并、共享信封夹具 | §3.8 | 行数与墙钟 | TLS 续期完成 `81af4ca`；共享夹具未做 |
| 11 | 门禁、交错 A/B、合并、推送、重启 daemon、handoff | — | 全量、routing:eval、authority-drill、web、release、多 Host 7×4 对照 | 见 spec §10.2；压测发现并修了 `277f8b3`、`134e27f`、`f9f5b55` |
