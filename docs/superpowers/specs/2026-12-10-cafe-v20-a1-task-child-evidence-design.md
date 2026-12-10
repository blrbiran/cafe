# Cafe v20 A1 展示子单读取

关联 #319。[A0 证据](2026-12-10-cafe-v20-a0-evidence.md)中，混合列表查询取回对任务状态有用的 1,021 个子单，约 333 kB JSON。单父单读取可直接让索引查找受限，混合场景需要保留批处理。

## 取舍

1. **单一 Thread 范围的父单走现有有界排序，其余沿用原批查询。** 对一个 Thread 范围的父单，SQL 可用 `WHERE parent_thread_id = ?`、`ORDER BY created_at DESC, thread_id DESC` 和 `LIMIT`，无需对所有子单排名。A0 现有正式上限下返回等价的 1,002 行，CLI VM 指令由 61,148 降至 25,046。200 父单时保留窗口查询合并往返。本轮选择此切片。
2. **只读取任务所需字段。** 单次 SQLite 多路径 `json_extract` 比逐字段取 JSON 快。在交替顺序的合成对照中，600 字节回复的混合页返回约 824 → 51 kB，查询加解码约 2.77 → 2.88 ms。小元数据混合页约 2.35 → 2.60 ms。较宽元数据的收益不足以抵消一般路径的成本、SQLite JSON 语义转换和长期维护。保留原 JSON 解码。若实况观测到解码或分配主导，再研究可用事件重建的窄事实。
3. **逐父单查和额外持久化摘要。** 200 父单的稀疏、混合对照均显示逐父单增加总查询时间。额外摘要会写入常态路径，先不加。

## 保持语义

改动限于 `ThreadRows.childrenForParents` 的 loose 分支。只在去重后恰有一个 loose 父单且 `cap` 是非负安全整数时选单父单 SQL，其他 cap（如 `-1`、`1.5`）维持窗口谓词。可以同时存在旧轮次 exact 父单，它们走自己的查读。仍按索引列找行，按原 `threadMeta` 解码，保留旧 JSON 可选字段、`closedAt` 缺失/为零/为 null、以及现有来源和澄清判定。`LIMIT` 需保留 `ROW_NUMBER() <= cap` 的成员关系，包含默认上限 10,001、生产上限 10,000、零和非正值。`partial` 仍在所选行数等于上限时为真，且按原逻辑早于任务 reducer 过滤。选择成员按 `(created_at DESC, thread_id DESC)`，保留同毫秒 cutoff 的既有次序。

历史 exact 分支继续读取原未截断集合，排序 `created_at DESC`；同 Thread 的历史与当前请求并存时 exact 优先。从 Root `thread/task-statuses` 或 HTTP 详情走到相同 `ThreadViews.projectTaskMetas` 的任务状态字段也使用优化，详情正文、子单分页、精确 Order 查询、取消、授权和恢复路径维持各自读取。Root 结果与本地 fallback 的合并规则照旧。现有同步可见性、schema、wire protocol 均继续适用。

## 验收

- 用真实 `childrenForParents` 对同毫秒数据测单父单和强制多父单的窗口基线。核对实际成员顺序、恰到上限的 `partial`、低于上限及默认/零上限。用计划或 SQLite 工作量证明单父单无需窗口函数，生产入口无需多一次查询。
- 复用任务列表投影用例验证 Root 兜底、旧轮及确切状态。另确认超出 10,001 的历史 exact 候选仍参与判断，已有真实快照、详情、权限、澄清及取消回归继续通过。
- 用 A0 当前 checkout 和变更前的可复跑基线，记录计划、行数、返回字节和可选 SQLite VM 计数。标记绝对耗时仅为本机报告。多父单语句计划和返回保持一致；代码只改选 SQL，使用原有索引和缓冲边界。
