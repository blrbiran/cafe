# `pending_events` 是正式的因果缓冲

Round 93（2026-12-08，用户拍板）。此前计划在游标复制成熟后“退役” `pending_events`；本 ADR 撤销该计划。

## 决定

1. **保留 `pending_events`（`packages/daemon/src/store/pending.ts`）作为已认证 Host 链路上的因果缓冲。** 一个事件在其依赖（Order 创建、assignment、投递、回复）到达前到达时，暂存；依赖记录后重放（`replayAssignmentEvents`）。容量满时失败关闭，不淘汰。
2. **乱序的来源是实时扇出与直连，不是复制游标。** Order 的后续事件可以经直连或 Root 先于创建到达；游标复制只负责补缺口。要让复制本身保证因果序，仍需跨来源跟踪依赖——即重建这张表。
3. **门禁：** `tests/causal-reorder.test.ts`（三 Host、TLS、Root 先收到后续事件）必须保持绿；它断言暂存路径被走到、三台 Host 收敛、无残留暂存。

## Consequences

- 代码注释与 handoff 中“计划退役”的表述删除。
- 若将来改为按来源有序 + 依赖向量的复制协议，需另开 ADR，并以本门禁为验收。
