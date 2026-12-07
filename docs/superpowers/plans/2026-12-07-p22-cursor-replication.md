# P2.2 计划：游标拉取替换时间窗补齐

父设计：[v5 总纲](../specs/2026-12-07-cafe-architecture-master-plan-v5-design.md) §3 P2.2。
前置：P2.0（append O(1)）与 P2.1（`(origin_host, origin_seq)` + 游标）已落地。

## 现状（已核对代码）

| 机制 | 位置 | 行为 |
| --- | --- | --- |
| `markBackfill(threadId, force)` | daemon.ts:5249 | 记一个 `kv["backfillSince"][threadId] = now` |
| `flushBackfill()` | daemon.ts:5265 | 连接 Root 时，对每个记号读 `readEventsSince(since - 10min)`，分批 `threadBackfill` |
| `threadBackfill` handler | daemon.ts:7145 | 接收方算一次 `readEventsSince` 窗口，跳过已知 id |
| 报告即时补齐 | daemon.ts:1622、7694 | 单条 `order.reported` 直接走 `threadBackfill`，与 flushBackfill 无关 |

要删的是**时间窗猜测**：断线开始时刻、`BACKFILL_SKEW_MS = 10 分钟`、接收方"读一段回来找 id"。

## 设计

### 发送方

`Methods.threadEventsSince { threadId, originHost, seq, limit }` → `{ events, done }`
- 实现：`store.readOriginEventsSince(threadId, originHost, seq, limit)`；`done = events.length < limit`。
- 只读、不改状态；授权沿用现有 Host 链路认证（`host_identity` 已绑定），不新增权限推导。

### 接收方

```
pullThread(threadId):
  for each origin in store.originsOf(threadId):      // 我们已知的 origin
     loop:
        cursor = store.replicationCursor(threadId, origin)
        page = peer.request(threadEventsSince, { threadId, origin, seq: cursor, limit: 500 })
        if !page.events.length: break
        for env in page.events:
            recordEvent(env, { from: peer, skipTrack: true })   // 幂等：event_id 冲突即跳过
            store.advanceReplicationCursor(threadId, origin, originSeqOf(env))
        if page.done: break
```

- **原地推进**：每页应用后立刻推进游标，断在中途也只重拉一页，不会重放整个窗口。
- **不重编号**：`recordEvent` → `appendEvent` 对已存在的 `event_id` 是 no-op；新行的 origin 对保持发送方给的值（P2.1 已保证）。
- **触发点**：`dialRoot` 连接成功后，以及 direct link 建立/重建后，调用一次 `pullAllThreads()`（沿用 `backfill` 集合的语义：只拉"Root 离线期间写过"的 Thread；集合仍在，删的是时间戳猜测，不是这个集合）。

### 报告即时补齐

`report` 的两处 `threadBackfill({events:[report]})`：保留"立即推一条"，但去掉 `markBackfill` 的 10 分钟 skew——推的是同一条事件，接收方按 `event_id` 幂等，不需要时间窗。

## 保留 / 删除

- 删除：`flushBackfill`、`BACKFILL_SKEW_MS`、`BACKFILL_BATCH`、`threadBackfill` handler 的 `readEventsSince` 窗口计算、`kv["backfillSince"]`（`kv["backfill"]` 集合保留，改名 `replicationDirty`）。
- 保留：`threadBackfill` **方法本身**一个发布窗口（旧 peer 仍在用），但新-新 Host 之间走 `threadEventsSince`。
- 保留：`readEventsSince`（`report` handler 仍用它做已知 id 去重；它不是时间窗猜测的语义，是"窗口内已知 id"的廉价判断——评审若判定可删，另案）。

## 门禁

1. 三链路（Root→子、子→Root、离线直连）× 明文/TLS：断线 → 写入 → 重连 → 源端与目标端的 `(origin_host, origin_seq)` 集合相等。
2. 丢 ACK：`threadEventsSince` 响应被抑制后，游标不前进，下一次 `pullThread` 补齐（负对照转正）。
3. 幂等：同一页投递三次，目标端 events 行数不变。
4. `replicationLag()` 归零作为"补齐完成"的确定性判据（替代原来的墙钟等待）。

## 风险

- **旧 peer**：`threadEventsSince` 是新增方法，旧 peer 会回 `unknown_method`。用 `ordered-replication-v1` capability 门控：任一方向缺失就走旧 `threadBackfill` push，不 fail。
- **无 origin 的存量行**：P2.1 的导入路径会给 `origin_host` 但没有 `origin_seq`（`nextOriginSeq` 在导入时按行递增补号）。补齐只针对 `origin_seq IS NOT NULL` 的行；缺失的走一次 `importThread` 重导。