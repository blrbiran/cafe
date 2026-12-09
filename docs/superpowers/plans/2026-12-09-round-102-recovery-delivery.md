# Round 102 plan — 恢复投递（spec：`specs/2026-12-09-cafe-recovery-delivery-design.md` rev.3）

分支 `round-102`。每步先写/改测试（TDD），`npm run test:changed`，一步一提交。

1. reducer（`domain/order-core.ts`）：`OrderState.sent`；`order.delivered` 按 assignmentId 进 `sent`；`dispatch-start` 出、`dispatch-verified` 进；`unsent` 命令；ack 计时对未送出目标（有候选 → 「recipient unavailable after restart」，否则无操作）；`retry-ack` 先出 `sent`；`armFromState` → `{dispatch, ack, heartbeat}`。单测：`tests/order-core.test.ts`。
2. shell + daemon：等待表（`Map<agentId, Set<Tracking>>`）、`park`/`wake`/`wakeAll`、`remoteRoutesFresh`（初值 isRoot；快照、rootFailed、connectRoot 提前返回置位）、registry delta → `setImmediate` 唤醒、`finishOrderRecovery` 唤醒、`finishTracking` 清理；删 `resumeReplacementDispatch`/`needsDispatch`/`uncertainAssignments`；`retryClarificationAck` 不再轮询；R6 被跳过的 assignment；R6b `pullAndDeliver`。
3. 接收侧去重（R5）。
4. 测试：I1（去掉 SHORT）、I2 durable 新进程、I3 routed 未 assigned、I5 staged、I6 远端 delivered、I7 去重、I8 取消、I9 无计时器、I11 升级回答重启、I12 Root 先收 sync、I13 候选 fallback。
5. 合并前：`npm test` 一次；多 Host 压测（时序相关）。
