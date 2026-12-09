# Round 98 执行账本（#319 v14）

spec：[v14 总纲](../specs/2026-12-09-cafe-architecture-master-plan-v14-design.md)（§9 评审处置优先于 §3）。分支 `round-98`。

## 计划（评审后）

| 批 | 内容 | 验收 | 状态 |
| --- | --- | --- | --- |
| A | 删严格 relay、roster CAS；roster 发布改有确认的请求 | 全量；team-*；host-assignment-relay | 完成 |
| F | 迁移阶梯（`user_version`）；评审 #16 的三条护栏 | schema-ladder（含变异验证、拒绝更新的库） | 完成 |
| B | L9：初次指派并入 created/routed；`eventRoute`/`eventAssignments` 单一读者入口；tracking 先于创建事件；创建失败恢复内存 meta | 全量；golden fixtures 不改；causal-reorder 改为暂停 delivered | 完成 |
| C′ | L10-lite：游标并入 `applied`（阶梯 v2），只在前进时写；一提交一帧（`thread/events`，协议 4） | replication-*；多 Host 压测 7×4×3 与 main 对照；`perf-p99 --pages` 交错 | 完成 |
| E | L11 先量：负载下读延迟与主线程占比，按数据决定 | perf-p99 | 量过，不做（spec §10.2） |
| T | 测试整理（随各批） | — | 随做 |

## 记录

- A：−1,210/+60 行（含 4 个测试文件）。阶段 A 首次全量 329 文件 2 个失败（pi-extension 对话框、direct-links TLS 中断），单独重跑 3×105/105 通过，判为负载 30–60 下的偶发。
- F：阶梯测试做了变异验证（绕过阶梯时第一条测试失败）。
- B：评审 #12、#13 全部落地；`armFromState` 保持只对 `order.replaced` 走 `needsDispatch`（理由见 spec §9 #13）。
- C′：协议 4；`doctor`、`v4-31-cli` 的夹具硬编码了协议 3，改为 `PROTOCOL_VERSION`。
- 代码评审（`ecc:code-reviewer`，只读）：0 CRITICAL / 0 IMPORTANT / 5 MINOR；#1–#4 已修（`767ca7d`），#5（广播的 relay 证明随目标数平方增长）随 L10 完整版。
- 实测与结论见 spec §10.2。基线工作树在 scratchpad，A/B 后移除。
