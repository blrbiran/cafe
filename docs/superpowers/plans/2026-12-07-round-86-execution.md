# Round 86 执行记录：#319 Phase 2 起步（P2.0 + P2.1）

设计：[v5 总纲](../specs/2026-12-07-cafe-architecture-master-plan-v5-design.md)（含独立评审的 4 CRITICAL 修订）。
下一片：[P2.2 计划](2026-12-07-p22-cursor-replication.md)。

## 已完成

### P2.0 写路径回到 O(1)（两个实测缺陷）

初稿只诊断出一个（导出侧全文件前缀哈希）。实现中又发现第二个更严重的：

1. `readJournalFile` 的页预算写成 `next - from`，而 `next` 只在消费整行时前进。一个 64 KiB 块消费了零字节，循环一路到 EOF——**「每次访问 2 MiB 有界导入」从来没有生效**，任何首次读都是整文件同步解析。修复：按整行边界累计到预算即停，并把未消费的剩余作为 `carry` 带到下一页。
2. `importFile` 在只读一页后就把**整文件**签名记成「已导入」。这意味着修好①之后会**静默截断** >2 MiB 的 Thread。修复：签名只在 `page.complete` 时写；中间页只写自己的前缀哈希与 `import_offset`。导入调用本身循环到 EOF（页界只是内存上限，不是答案上限）。
3. `exportEvents` 每次 append 对整文件算 SHA-256。修复：导出侧写空前缀哈希——刚写的字节不需要证明；空哈希让 `importOffsetOf` 在第一次非我方改动时从 0 重读（这正是该付全量读的情形）。

导数（同一夹具）：修复前 0.54 → 3.72 ms（1k→9k 事件，线性增长）；修复后 0.29 → 0.28 ms（平坦，且比原来第一次 append 还快）。12,000 行首次导入：17.8 s → 0.26 s（`nextOriginSeq` 的每行 `MAX` 改成每页一次的内存计数器）。

门禁是确定性的：`tests/append-io-cost.test.ts` 断言稳态 append 的 `journalIoStats.bytesRead` 与 `prefixHashCalls` 都为 0，并有外部追加、同长度重写、三页导入、分页续读四个回归。

### P2.1 复制位置

`events` 增加 `origin_host` / `origin_seq`，唯一键 **`(thread_id, origin_host, origin_seq)`**；新增 `replication_cursor`、`readOriginEventsSince`、`advanceReplicationCursor`、`originsOf`、`replicationLag`。

关键语义（评审修正后）：
- pair 由**产生**事件的 Host 分配，并**写回 envelope**，随 fan-out 与导出的 JSONL 传播；接收方保留原值，不重新编号。
- 同一 `event_id` 的重复投递仍是幂等 no-op；**位置冲突是抛错**，不是 `INSERT OR IGNORE`（后者会静默丢一个不同事件）。
- 位置是每 Thread 的：索引缺 `thread_id` 会让每个 Thread 的首事件都撞在位置 1——实现时确实踩中了，`direct-links` 红了，已补回归测试。

## 验证

- `tests/replication-position.test.ts` 8 例；`tests/append-io-cost.test.ts` 5 例。
- 受影响的既有套件：`direct-links`、`clarification-direct`、`host-assignment-relay`、`followup-recovery`、`journal-answers`（冻结答案表）——冻结表抓到了新增字段，按「剥离传输元数据、不动读语义」处理，而不是改期望值。
- 全量：291 文件 / 1,796 通过 / 2 跳过后零失败；typecheck 干净；routing 67/67；Web check + build 通过；`scripts/authority-drill.ts` 11/11（其中一处夹具也要修正：它在打戳前克隆 envelope，重放就变成了不同 json）。

## 账本（实测）

| 指标 | Round 85 末 | Round 86 末 | Δ |
| --- | ---: | ---: | ---: |
| 产品 TS/TSX | 42,625 | 44,736 | **+2,111** |
| 测试行 | 35,767 | 36,693 | +926 |
| `store.ts` | 2,226 | 2,438 | +212 |
| `daemon.ts` | 9,008 | 9,021 | +13 |

**本轮是净增，不是净减，且要如实说明原因。** 增量几乎全是 P2.1 的新功能（复制位置、游标、导入分页重写）与它们的测试；本轮没有删除任何一条既有臂——删臂属于 P2.2（`flushBackfill`/时间窗）和 Phase 3（影子状态机）。把 P2.0 单独看：它净增约 10 行产品代码，但把 append 的历史斜率从线性变成平坦，并修好了一个从未生效的 2 MiB 页界。

## 刻意的取舍

- **P2.2（线级替换）本轮不做。** 评审指出初稿的游标设计有三个未写缺口（新 origin 发现、在线实时触发、child→Root 方向），照原稿实现会静默漏事件。已写进 spec 与独立 plan，留待下一轮。
- **`origin_host` 在明文网络仍是 `host` slug。** 与 ADR-0003 的既有身份观一致；评审建议持久化一个与 TLS 无关的 `hostId`，列 P2.2 前置。
- **`pending_events` 不再声称「Phase 2 退役」。** 它的最小删除条件写进了 spec §3 P2.3。