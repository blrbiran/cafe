# Round 91 执行账本（v8 总纲 · A 段 + B2 + 评审返工）

父设计：[v8 总纲](../specs/2026-12-08-cafe-architecture-master-plan-v8-design.md)（含 §9 独立评审记录与采纳情况）。
用户拍板（2026-12-08，第二轮）：优先级 性能 > 技术债 > 算法 > 可维护 > 行数；spec 过独立评审；每阶段一笔 commit；做完 local merge 到 `main` 并 push 一次；必须等人的事项记入 handoff。

## 已完成

| 段 | 内容 | Commit |
| --- | --- | --- |
| 0 | shutdown 竞态：`flushBackfill` 在 `stop()` 后调已关闭的 Store | `59d85bf` |
| A1 | JSON 响应 > 1 KB gzip；pinned 传输 gunzip | `8e27e85` |
| A2/A3 | 频道时间写时盖章 + 参与者差量写入（`putThread` 4.44 → 0.18 ms） | `9dbf8f8` |
| A4–A7 | `terminal` 生成列 + 覆盖索引；`originsOfMany`；`latestFinalReplyByTime` 点读；`final_answer` 部分索引 | `82f3349` |
| 返工 | 见下 | `b1f4220` |
| B2 | `childrenForParents` 批量（snapshot 的 N+1） | `b1f4220` |
| C | `store/inbox.ts` 首个「事务归组合根」的领域切片；`architecture-boundaries` 阻止领域 import 组合根 | `09e1fe3` + `737fd9e` |
| D3 | supervisor 原子写搬到 `proc/atomic.ts` | `888b167` |
| D5 | 删两个零调用包装 + 一个重复类型成员 | `db3b5cd` |
| D2 | `server.ts` 请求原语搬到 `api/http.ts`（1,604 → 1,459 行） | `a6096ab` |
| F1 | `tests/harness/pair.ts`：`tmpHome`/`rootChild`/`restartableRoot`，增量新增 | `fdd21e4` |
| F2 | **核实后无可删**：e2e/routing-rules、sse-envelopes/sse-framing、store-order-markers/order-facts 都是分层互补 | — |
| 全量 | 304 文件 / 1,872 通过 / 2 跳过 / 零 unhandled error，墙钟 248.6 s → **120.9 s** | — |

## 评审返工（独立 subagent，2026-12-08）

采纳并已实现：

1. **A6 排序语义**（CRITICAL）：新增 `latestFinalReplyByTime`（`ORDER BY at DESC, seq DESC`），`fullLatestReply` 改用它；`finalReply` 保持追加顺序给 `recover`。`tests/latest-final-answer.test.ts` 钉住乱序与同刻 tie。
2. **A1 字节门槛**：`json.length` → `Buffer.byteLength(json)`。
3. **A1 `daemonFetch`**：注释写明不得加 `accept-encoding`，否则必须自解压。
4. **A2 批量删除**：`bumpChannelStats(..., deferTimes)`，`deleteThreads` 每频道刷新一次。
5. **A3 oracle**：改成「稳态 = 当前轮；backfill 后 = 全量」。
6. **A4 索引**：加 `thread_id` 成覆盖索引；补 query-plan 用例。
7. **A5 收尾**：`pullLagged`、replication-state、drain 全改 `originsOfMany`。
8. **A8 钉死**：四条路径（append/export/import/delete）+ reopen 种子，各一条对全表 oracle 的用例（`tests/export-lag.test.ts`）。
9. **B2 分裂**：`childrenForParents` 显式分 exact/loose；`currentOrderIds` 取消 32 条分块。
10. **B3 删除**：`events` 无正文索引列，改成承认「全扫 + budget + truncated」。

spec §9 已按上述逐条记录；§1 的规模数字按评审核正。

## 实测（本机 macOS arm64 / Node 24.22.3）

| 场景 | 改前 | 改后 |
| --- | ---: | ---: |
| `putThread`（2,000 Thread，52 参与者） | 4.44 ms | **0.18 ms** |
| `recentThreadsForReplication(500)` | 0.71 ms | 0.15 ms |
| 500 × `originsOf` | 5.87 ms | 0.53 ms |
| `fullLatestReply`（500 事件 Order） | 0.67 ms | 0.03 ms |
| `exportLagSeq` @10,000 Thread | 4.24 ms | ~0.002 ms |
| `/api/snapshot` 线上载荷 | 90,834 B | 17,804 B |
| 200 Thread CJK 摘要 | 567 KB | 3.9 KB |

## 非显然的决定

1. **A6 用两条事实查询而不是改一条**：`finalReply` 的另一个调用方（`recover` 恢复 final-reply 时间戳）问的是「追加顺序最后一条」，与读者的「时间最大者」是两个问题。改一条会静默改行为。
2. **A4 用 VIRTUAL 生成列**：`PRAGMA table_info` 不列生成列，迁移检查必须用 `table_xinfo`，否则重开 home 会重复 ALTER。
3. **A8 不删**：评审说收益低，但实测 10,000 Thread 是 4.24 ms 且随历史增长；用四条路径的等价用例把维护面钉住，比删掉一个真热点更好。
4. **B2 保留 exact/loose 分裂**：一次无 `parent_order_id` 的批量查询会把更早 turn 的子 Thread 混进当前 turn 的 `taskStatus`（#237 回归）。

## 必须等人

- **B3 worker 环境白名单**（v7 遗留）：real runtime 依赖哪些变量未确认；当前 worker 仍继承 daemon 全量 env。
- **D1 其余拆分 / D2–D4 / C / D / E / F**：本轮只做了 A 段与 B2；容器拆分与测试收敛未动。
- **E1 teams G2/G3**：证明不了就停在 G1。
- **E2 `pending_events` 退役**：需要三 Host 因果乱序用例。
