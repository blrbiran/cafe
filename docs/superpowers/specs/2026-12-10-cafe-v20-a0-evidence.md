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

## Round 107 可重复读侧对照

运行 `node scripts/a0-read-matrix.ts --sqlite-stats --clarification-index`。脚本用临时 Home 调用真实 Store 读方法，记录实际 SQL、返回行及 `json`/`meta` 字段的 UTF-8 字节。100 与 10,000 两档都固定 1,000 个同父子单以及 3 个开放 Thread。查询计划来自 Node 24.22.3 的 SQLite 3.54.1。可选的 `--sqlite-stats` 在同一合成库上用 SQLite CLI 3.51.0 重放绑定后的 SQL，报告该引擎的全表扫描步数和虚拟机指令数。全表扫描步数无法代表索引范围扫描、排序或 FTS 内部工作，也不等于 Node 进程的 SQLite 工作量。搜索追赶发生在不断变化的库中，只记录实际读到的行和字节。

| 场景 | 100 条历史 | 10,000 条历史 | 计划或行为 |
| --- | ---: | ---: | --- |
| 精确关闭 / 缺证关闭 | 1 / 0 行，41 / 22 VM 步 | 1 / 0 行，41 / 22 VM 步 | `events_order_type_seq` 与 `events_previous` 各自查证 |
| 精确结果标记 | 3 条 SQL，合计 1 行、48 VM 步 | 同左 | `events_final_answer`、`events_order_type_seq` |
| 精确事件窗口 / 替换窗口 | 5 / 2 行（含引用回表），103 / 55 VM 步 | 同左 | 精确窗口保留替换原始事件，关闭视图把替换投影成取消 |
| 深页的数据查询 | 50 行、11,431 字节、364 VM 步 | 51 行、11,883 字节、369 VM 步 | `(thread_id, seq)` 游标定位。另有 2 条小查询取尾端与锚点，51 行用于判断下一页 |
| 追问历史（含接受回复引用） | 3 行、823 字节、44 VM 步 | 3 行、829 字节、44 VM 步 | `events_thread_history` 加正文点查，实际历史 2 个事件 |
| 恢复开放首/尾页 | 2 / 1 行，20 / 38 VM 步 | 同左 | `threads_open_created`，用 `(created_at, thread_id)` 翻页 |
| 待澄清恢复 | 1 行、384 字节、4,445 VM 步 | 1 行、384 字节、44,045 VM 步 | 全扫 `threads`，含未答、已答、非澄清样本 |
| 精确子单限额 / 展示分组限额 | 各 16 行、5,216 字节，107 / 58,190 VM 步 | 同左 | 两条 SQL 的业务边界不同。分组查询在裁剪前执行窗口函数和部分排序。夹具上限 16 用来显露差异，正式展示当前用 10,000 |
| 搜索已追齐，命中 / 未命中 | 3 / 0 行（含引用回表），89 / 20 VM 步 | 同左 | FTS5 和事件回表，实际 2 个命中，另有 2 次固定进度读取 |
| 首次搜索且索引完全落后 | 分页读 106 事件、24,718 JSON 字节，104 次去重查证 | 分页读 10,006 事件、2,329,628 JSON 字节，10,004 次去重查证 | 按 `rowid` 分页赶齐，另含命中和引用回表 |

真实 Agent `order/result` 入口的授权对照沿用 `tests/result-closure.test.ts`。原请求者可查精确旧轮次结果，其他 Agent 和缺创建证据均被拒绝。与查询计划、历史分页、澄清恢复和搜索一起跑，7 文件 42 项通过。`tests/order-authority-baseline.test.ts` 另有 3 项通过。上述 SQL 矩阵没有用 Store 调用替代入口授权验收。

### 候选对照与取舍

待澄清查询的原谓词适合一个窄部分索引。`--clarification-index` 在同一读夹具加实验索引，核对返回对象完全相同。10,000 档的全表扫描步数 11,006 → 0，VM 步数 44,045 → 11。单次带跟踪的读取约 7.8 → 0.1 ms，只用来判断量级。用 `pages-gate.ts run --orders=120 --history=10000 --save=<新临时目录>` 获取同轨迹，再将 `a0-read-matrix.ts` 中的 DDL 传给 `sql-pages.ts` 的 `compare(loadTraces(dir), [{ name, setup }])`。对照两臂各 21,917 WAL 帧、1,987 COMMIT、零 replay 错误。这条负载没有创建或回答澄清，不能估计命中该索引的写放大。新增谓词仍会在常规元数据写入参与判断。收益局限在启动的一次读取，先搁置索引，等大库恢复剖面显示它占显著份额再做实况对照。

**单父单展示点查候选。** 对同一个父单，`listByParent` 与展示分组查询返回相同的行、顺序和 JSON 字节。夹具上限 16 时为 58,190 → 420 VM 步。按现有正式上限 10,000、实际返回 1,002 行时为 61,148 → 25,046 VM 步，两边仍需读取 326,553 字节。两个数字描述诊断用的 SQL 工作，不能外推为端到端提速。

**200 父单展示对照。** 稀疏页中 20 个父单各有一个子单。混合页用 1 个含 1,002 个子单的父单替换其中一个稀疏父单。两种查询按父单返回相同的行、顺序和 `partial`。稀疏页批查询 1 条、3,053 VM 步，逐父点查 200 条、3,200 VM 步。混合页批查询 1 条、64,101 VM 步，逐父点查 200 条、28,212 VM 步，两边都返回 1,021 行和 333,043 字节。单次 Node 诊断中批查询/逐父点查约为 0.4/2.6 ms（稀疏）和 3.6/4.6 ms（混合），跟踪开销也随语句数变化，不作性能门槛。规则上保留列表批查询，单父单候选与窄字段方案各用真实快照验收。

**下一项读侧优先级**是只读取任务判断需要的字段。验证是否能较少解码正文和展示字段，同时保持按 Thread 和按 Order 的区别、`partial`、跨 Host 结果、待澄清与已报告语义。仍以实际快照、语句数和返回字节对照。单次重启读和首次搜索补历史继续用各自负载衡量。

**写侧**继续找保持同步恢复、父子、权限事实的等价写入。若考虑移出纯展示字段，先确认没有命令和恢复调用者，再验证提交后投影前进程退出、删后重放、WS/快照前后顺序和读写总成本。现有实验没有支持修改 CREATE/CLOSE 时序、调整 COMMIT 调度或删索引，生产事务和 schema 维持原版。
