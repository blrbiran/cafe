# Round 88 执行计划（v6 总纲 · 第一批）

父设计：[v6 总纲](../specs/2026-12-07-cafe-architecture-master-plan-v6-design.md)（已过独立评审，含 §9 评审记录）。
基线：`2e41d74` 之前的 `main`。本轮所有 commit 在其上逐笔叠加。

## 本轮做了什么（与总纲阶段的对应）

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| P0 | 固定负载矩阵 + 两个真实查询计划缺陷 + 确定性门禁 | **完成** |
| P1.1 | `src/net/addresses.ts` | **完成**（搬移） |
| P1.2 | `src/artifacts.ts` | **完成**（搬移） |
| P1.3 | `src/mirrors.ts` | **完成**（搬移） |
| P1.4 | `src/health.ts` | 未做：评审指出它有写副作用，证据不足不做（见 §"为什么停在这里"） |
| P1.5 | `src/orders/shell.ts` | 未做：同上，计时器所有权需要先补泄漏断言 |
| P2 | 游标复制 | 未做（需要真实多 Host 验证，见 handoff） |
| P3–P5 | teams/routing/客户端 | 未做 |
| P6.1 | 删两个真冗余测试块 + 陈旧配置项 | **完成** |
| P6.2 | `channelStats`/`channelOutcomes` 增量计数 | **完成**（9.0 ms → 0.012 ms @ 20k Thread） |
| P6.3 | 启动扫描与读路径的 O(history) 修正 | **完成**（见下） |

## P0 实测缺陷（不是优化，是回归）

两处都是"承诺已满足、实际没有"的读路径。

### 1. `nextOriginSeq` 没有重复 partial index 的谓词

```sql
-- 索引
CREATE UNIQUE INDEX events_thread_origin_seq
  ON events(thread_id, origin_host, origin_seq)
  WHERE origin_host IS NOT NULL AND origin_seq IS NOT NULL;
-- 旧查询（缺 WHERE 谓词 → planner 用不上 partial index）
SELECT COALESCE(MAX(origin_seq),0) FROM events WHERE thread_id=? AND origin_host=?;
```

实测：10k 事件 0.81 ms，50k 事件 4.12 ms。修后（补上谓词）0.38 ms 且 10k/50k 相同。

**为什么 Round 86 没发现**：那次的 append 测量没有覆盖 `nextOriginSeq`（它只在没有 `originSeq` 的新事件上跑），所以斜率看起来是平的。

### 2. `readOrderClose` / `readOrderEvents` 的 OR 跨两列

```sql
-- 旧
... WHERE thread_id=? AND ((order_id=? AND type='order.closed')
                          OR (previous_order_id=? AND type='order.replaced'))
ORDER BY seq DESC LIMIT 1
```

planner 退回 `events_thread_seq` 全 Thread 扫（10k 事件 3.13 ms）。修成两个 `UNION ALL` 半查询，各自走 `events_type_order_seq` / `events_previous`（0.03 ms）。

### 3. 三个 O(history) 点读

| 位置 | 旧行为 | 修法 |
| --- | --- | --- |
| `thread()` 的 `openingBody`（#291） | 解码整个 Thread 找第一条 creation | `openingOrderBody()`：一条索引行 |
| `history()` 的候选行 | `SELECT` 全部候选行，只在 JS 里截 12 条 | `readMatchingEvents()` 按 200 行分页，命中即停 |
| 澄清补齐的事件成员判断 | 解码整个 Thread 建 `Set` | `existingEventIds()`：主键点查 |

### 4. 两个按事件计费的热点

| 位置 | 旧行为 | 修法 |
| --- | --- | --- |
| `evictCaches` | 缓存一超上限就对全部 meta 排序（稳态常驻），每个 heartbeat 付 O(M log M) | 1.25×/0.5× 迟滞，排序摊薄 |
| registry delta | 每次 delta 重读并 `JSON.stringify` 全 registry | delta 自带 `upsert`/`remove`，只写这些行 |

### 5. 无界内存

| 位置 | 旧行为 | 修法 |
| --- | --- | --- |
| Thread SSE 流 | 每个连接保留它写过的全部 event id，随流量无限增长 | 保留 id 集（跨 replay/live 去重的契约），但上限 4096，按插入序淘汰；`sse-backpressure` 的 7 条用例证明不能只靠 seq |
| 跟进投影扫描 | 每分钟从头扫全部 Thread，完成的也扫 | 只选无进度行或 `complete = 0` |

## 确定性门禁（替代计时断言）

- `tests/query-plans.test.ts`：用 `EXPLAIN QUERY PLAN` 断言 5 条热路径走索引。任何一次"把谓词写丢"都会红。
- `tests/channel-stats.test.ts`：增量计数与全表答案在插入 / 状态变化 / 活动推进 / 换频道 / 删除 / 重建 / 未建表回退七种序列下逐一相等。
- `scripts/perf-matrix.ts`（`npm run perf:matrix`）：固定负载矩阵，报告不是门禁。

## 实测（本机 macOS arm64 / Node 24.22.3，修后）

| 场景 | 1k 事件 | 10k 事件 | 100k 事件 | 备注 |
| --- | ---: | ---: | ---: | --- |
| append | 0.389 ms | 0.374 ms | **0.338 ms** | 修前 10k 为 4.48 ms；修后 100k 仍平坦 |
| `readOrderClose` | 0.029 ms | 0.027 ms | **0.028 ms** | 修前 10k 为 3.13 ms |
| `readEventsPage(50)` | 0.110 ms | 0.112 ms | 0.112 ms | — |
| 冷开 + 首页 | 0.140 ms | 0.133 ms | 0.135 ms | — |
| `listThreads(200)` | — | — | 0.267 ms @ 20k Thread | — |
| `channelStats` | — | — | **0.011 ms** @ 20k Thread | 修前 9.0 ms |

## 为什么停在 P1.3 / 不做 P2–P5

评审（v6 §9）指出两件事，我核实后同意，因此**没有**继续往下做：

1. **health 与 order shell 不是机械搬移。** `doctor()` 会改写 Host 记录、清理过期 refusal、可能持久化 `dropMarks`；`orders/shell.ts` 拥有 `Tracking` 计时器，只在 `stop()` 清理、由 `recover()` 重建。搬运前必须先补"计时器不泄漏""记录清理时序"的断言，否则全绿也不代表行为不变。
2. **P2 游标复制需要真实三 Host 验证。** 单元测试能证明游标推进，但"断线 → 写入 → 重连 → 集合相等"要在 `sim-hosts.sh` 的三 Host 环境里跑；本轮没有在隔离 home 里搭起来。`ordered-replication-v1` 仍在 `UNIMPLEMENTED_FEATURES`，不会带病上线。

P3–P5（teams 拆分、routing 抽取、runtime/客户端收敛）依赖 P1 剩余两块和 P2 的门禁，不在本批。

## 账本

对基线 `c7c8413` 的实测 diff：

| 项 | 变化 |
| --- | --- |
| 产品（含 scripts） | 9 文件，+1,056 / −537，**净 +519**（其中约 +387 是 P6.2 计数器与 perf-matrix，其余是注释与断言） |
| 测试 | 9 文件，+221 / −186，**净 +35**；删 `store-events-read.test.ts`（135 行 / 10 用例）与 `order-facts` 的 33 行转发块，新增 `query-plans`(104) 与 `channel-stats`(98) |
| 产品总行 | 46,583 → 47,102 |
| 测试总行 | 37,214 → 37,250 |
| 测试通过数 | 1,832 → 1,826（净 −6：删 14 个重复用例，加 8 个门禁用例） |
| `daemon.ts` | 8,959 → 8,542（−417；P1 搬出 824 行，新增少量装配代码） |

**如实说明：本批不是减量批次。** 它买的是"承诺的复杂度真的成立"，以及能守住它的门禁。减量要等 P1.4/P1.5、P3、P5。
