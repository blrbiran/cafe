# Cafe v20 A0 写路径证据

#319，Round 106。对应 [v20](2026-12-10-cafe-architecture-master-plan-v20-design.md) §4.A。协议 7、schema 12，Node 24.22.3。以下仅是基线，不是优化后的结果。

## 确定性 WAL 写页

在隔离 home 运行 `node scripts/pages-gate.ts run --orders=120 --history=10000 --breakdown --save=<新临时目录>`。两轮均为三 Host、8 Barista、120 单、1,400 次事件追加、1,987 次 COMMIT、原样重放零错误，写页分别为 21,920 和 21,917，即 **182.667 / 182.642 页/单**。第二轮 15.655 页/事件、11.030 页/COMMIT。没有把两轮 3 帧差异当收益。按 trace 单独重放的总数与第二轮 live 相符：Root 9,831 帧 / 841 COMMIT，两个 child 各 6,046 / 6,040 帧及 573 COMMIT。

另在独立副本顺序回放第二轮 SQL；按外层 COMMIT 内成功追加的类型标记事务，依据 WAL 增量记录帧。每个事件类型均有 280 次（120 / 80 / 80），剩余 587 次 COMMIT 无事件，其合计与 21,917 帧一致。

| 提交包含 | 帧 | 页/该类提交 |
| --- | ---: | ---: |
| `order.created` | 6,789 | 24.25 |
| `order.delivered` | 1,553 | 5.55 |
| `order.acked` | 1,560 | 5.57 |
| `order.replied` | 2,777 | 9.92 |
| `order.closed` | 5,402 | 19.29 |
| 无事件（含投影、复制进度等） | 3,836 | 6.53 |

这是整笔事务的页数，不是把页归给单条 INSERT。原 harness 的留一重放显示 `events INSERT` 9,796 帧、`threads INSERT` 4,117、FTS 主表 insert 2,105、`UPDATE threads` 1,901、参与者 insert 1,436。索引留一值包括 `events_order_type_seq` 1,638、`events_thread_origin_seq` 1,618、`events_thread_history` 583、`threads_open_created` 560。**不能相加当可节省量**：留一重放可能让原本有用的后续写变成空写或报错，索引成本也已在语句成本里。默认场景不代表替换、广播、乱序或高扇出；harness 手动冲刷延后写，不测 150 ms 窗口内的合并收益。

## 数据权威与恢复边界

| 动作 | 提交时需要的事实与读者 | 边界 |
| --- | --- | --- |
| 创建、替换 | `events` 确定 Order、父子关系与被替换 Order；owner 授权和私有交付变体各有持久存储；`threads` 的 open/current 与父子索引被恢复、取消和澄清读取。 | `writeRecordedEvent` 有替换提前 append 及缓存回滚路径。不能只延迟 `threads` 插入就宣布可重建；上一轮已被替换、新一轮已提交但尚未入开放索引时必须能恢复。 |
| 投递、接收、领取 | 指派/接收凭证和创建据证决定目标、来源和去重；`events_thread_origin_seq` 守复制位置唯一性，`events_order_type_seq` 等用于精确授权证据。 | 本地和远端入口的授权证据不同，正常投递确认与 runtime 真正开始不是同一信号。缓存和重复消息不得提前承诺持久成功。 |
| 关闭、取消及晚到回复 | `readOrderClose` 通过按 Order/type 及前任 Order 的两路索引判关闭；精确结果还看最后接受答案、子单关闭及报告；重启枚举开放 Thread，恢复还要读取 owner-only 变体。 | `recordEvent` 可能在组内运行 reducer 和后续逻辑；外部 WS/HTTP 与复制日志仍须走提交闸门或提交钩子。 |
| 心跳 | 更新活跃度及租约，不是新的持久业务状态。 | 保留 live-only；不要为列表时间戳重新引入每次心跳写入。 |
| 展示与搜索 | FTS、频道统计、JSONL 可由权威源重建或追赶；参与者索引、活动索引和 `ThreadMeta` 字段须逐个确认调用者。 | 仅 UI 展示的列表/快照可短暂滞后。`?parent=` 澄清/取消决策、精确详情和恢复不在此授权范围。 |

## 命名查询对照样本

第二轮 Root 重放后读取同一个已完结 Order；深页与追问历史另用一条合成 10,000 事件 Thread。列的是**返回行数与未解析 JSON 字节**，不是 SQLite 扫描行数或 JS heap 分配。`query-plans.test.ts`、`history-index.test.ts`、`thread-paging.test.ts` 共 26 条已通过。

| 查询 | 计划证据 | 返回行 / JSON 字节 |
| --- | --- | ---: |
| 精确关闭（含替换分支） | `events_order_type_seq` 和 `events_previous`；只对两分支候选做末端排序 | 1 / 234 |
| 本 origin 最近位置 | covering `events_thread_origin_seq` | 1 / 0 |
| 精确最终回复 / 缺失 | partial `events_final_answer`，按 append 顺序取最后 | 1 / 3,282；0 / 0 |
| 10k Thread 深页 | `(thread_id, seq)` 唯一索引按游标定位 | 51 / 8,007 |
| 10k Thread 追问历史 | partial `events_thread_history` | 2 / 310 |
| 已结清负载的恢复页 | partial `threads_open_created` | 0 / 0 |
| 按 Thread 查搜索映射 | `search_meta_thread` | 2 / 0 |

这些观察足以拒绝按写页名次直接删索引，不足以冻结所有读侧预算。尚未形成可重复的全套候选对照：需补开放与待澄清正负样本、高扇出、越权真实入口、搜索热/冷命中与实际扫描量；不要从返回字节反推 SQLite 的内部成本。

## 决定

- **继续：** 优先比较保持同步恢复/父子/权限事实的等价写入，再单独验证只给展示用的短滞后；先在已提交创建/关闭后、投影前模拟进程退出，测重启恢复、WS/快照顺序、读写总成本。
- **暂停：** 不删上述索引、不改 CREATE/CLOSE 持久时序、不改 COMMIT 调度。没有读写同语义的候选数据，本轮没有改事务或 schema，也没有新的生产性能声明。
