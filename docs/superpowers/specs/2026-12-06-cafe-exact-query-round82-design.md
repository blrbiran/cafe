# Cafe #319 — 精确结果查询与扇出边界（Round 82）

依据 [架构路线图](../../specs/2026-12-04-cafe-architecture-roadmap.md)和 [Round 81](2026-12-06-cafe-kernel-extraction-round81-design.md)。目标是拆出首个可独立检验的结果读取边界、降低历史读取的实际工作量、把高扇出候选的选择语义钉牢。路线 A、JSONL 权威、K0–K4、协议、TLS 和授权保持不变；不接真实创建、续单、替换或终态写入，不做迁移或发布。

## 选择

- 采用精确 Order result 先行。三个结果入口共享同一结果组装，不共享授权和外部呈现。
- 不先搬 `projectTaskMetas` / `childView`：会拉进 Root RPC、名册、mirror 与澄清显示，搬移后仍有同一扇出成本。
- 不先拆真实命令 / 投递或切换权威：会把恢复及提交时序问题带进这片，且 C/D 尚未过门。名册和运行时不在第一片范围内。

## S1：移动结果组装，保持 I/O 与授权顺序

在 daemon 的 `domain/` 内抽 `projectOrderResult`，它接收现有 `ThreadMeta`、待查询的 `threadId`/`orderId`、已读取的精确窗口，以及原调用点提供的窄回调：子项读取、reply 现行 registry 地址、可选的授权 decline 地址。不接受 `Daemon`、Store、Peer 或文件路径参数；回调按原顺序懒执行，可测试，无外部依赖 import。只搬组装，不先改变 journal 的遍历次数，也不移掉 child summary 的 mirror 清理副作用；类型从实现推导，无新协议或 barrel。保留字段和缺省形状，不引入公共 DTO 变化。

- `taskOrderMeta`、源文件身份绑定（包括 `catchUpReports` 返回之后重验）、历史关闭的 open tracking 守卫、catch-up 条件和错误路径留在适配器。catch-up 后二次定位的两个分支都要保留并测试：返回 `undefined` 时沿用 catch-up 前的 meta 继续读；返回了不同文件时在任何 journal 读取前停止。
- 结果窗口里没有 final 时，`finalReplyAt` 回退到 `meta` 的同名字段（历史轮的该字段来自该 Order 自己的事件），并继续参与 `taskStatus`；窗口内 final 的 `at` 为 `0` 时以窗口值为准（`0` 不是缺失）。两种输入都要有表驱动用例。
- reply 只使用 registry 地址，无历史地址兜底；decline 仍基于原已授权 meta 的 registry/历史地址解析。只在授权入口组装 declines；仅 `unavailable: true` 时保留已知布尔 `started`。保留 final source、全文、append 顺序、最后 final 的 `at` 而非时间戳最大值。保留被替换旧轮 `cancelled` 以及晚到报告。序列只裁到现有 Order 窗口，不更名，不向 `order/resume-results` 扩展。
- HTTP 缺整单返回 404；如果 meta 可读但窗口缺 creation，目前 HTTP 可以返回不含 `order` 的结果，Agent RPC 则 `not_found`，Observer 使用已授权的 Order，三者保留原样。当前轮文件不匹配不调用 `readOrderEvents`；不泛称历史定位零访问磁盘。仅有一次完整结果窗口读取，不宣称整个请求只有一次 journal I/O。
- 测试：投影层给确定性混合事件、同时间戳/逆时间戳、两个地址策略、无 creation、子项选择；真实 HTTP 与注册 WS 沿用 `observer-read`、`result-closure`、`task-list-projection`、历史报告与 Root 补齐侧用例。边界检查禁止引入 `Daemon`/Store。

## S2：合并同一历史轮的两次尾扫；测量剩余成本

不把 `taskOrderMeta` 的 report/final 取证偷换为 `readOrderEvents` 窗口：前者会看到最新 creation 之前的历史相同 ID，后者停止于最后 creation。提供存储叶子方法 `readOrderResultMarkers(file, orderId)`，一次兼容反向遍历按原两个谓词独立找最新 report 是否存在、最新 final 的 `at`。仅在找到两项时短路；只接受 exact `env.orderId`，无证据与 `at=0` 不混淆；保持对畸形 JSON 的现行扫描行为。保留独立的 Order 定位和 close 判定，不用读结果窗口替换通用授权读取。不得把收件、授权、恢复证据从派生索引推断。这个切片消掉一趟兼容遍历，不承诺复杂度变成 O(1)。

对账基线是**固定 journal 快照**：现行两次尾扫各自打开文件、各自取 `fstat` 大小，外部 final 恰好落在两次打开之间时可被旧路径看见；合并后的一趟只观察一次文件范围。等价性以同一快照上的旧双谓词结果为准，并在容差说明中记录这一新鲜度差异；catch-up 之后的二次定位仍重新读，不复用 catch-up 前的结论。覆盖 report 与 final 顺序互换、无匹配、多轮、重复 creation 前的证据、operator final、坏行、无 LF 尾、非单调时间、缺失文件。一趟扫描用确定性计数锁住；同一 `taskOrderMeta` 仍可能在 Root catch-up 前后各执行一次，不能跨 await 缓存。用固定数据独立测显式的两扫与一趟尾扫；报告高扇出及大 journal 的剩余扫描。可在 `/api/health.metrics` 加聚合索引统计，区分缓存命中、构建、未获得索引、读回用量；计数不能当作 fallback I/O 或堆占用。若无法可靠区分 fallback，则如实命名和记录未测部分，不添加运维开关。

## S3：高扇出与退场判定

保留现有 10,000 Thread 和 10,001 exact Order 选择器；exact 在同 `created_at` 并列的成员集合不能因索引改变。先用同夹具核对 `perf-task-fanout`（完整/截断/边界变更）及 `perf-task-fanout-exact`（失败的 tie-breaker 对照）；对近期可安全改进优先去掉确实重复的读取/物化。任何替换都要证明：同集合/结论、Root 合并与稀疏同页父项、变更和重建代价、无隐式授权或 mirror 读副作用变化。`localTaskChildren` 调用 `summaryMeta` 时可能清理 mirror mark，不以 reducer 没读 `mirror` 为理由直接删掉该调用。若没有过门的候选，不加 schema、不接产品；提交可复现证据和实现阻断原因。仅合并证实重复的夹具/断言；每项写明保留下来的独立证据，不凑删行数。

## 验证与交接

每片独立测试、评审和提交，最后本地合并 `main` 后跑 Node 22 全量、根/Web 类型和 Web 构建、离线路由与隔离安装包冒烟。使用固定版本的对照，热读中位/最大值不写作 p99；生产容量、长跑与同持久等级对照仍独立验收。已知 Linux 目录重建授权用例留在 CI，不删除或降级。本轮 worklog 和记账在 roadmap/handoff；不读写外部台账，不把 #319/#321/#323 标完成。普通 push 只在计划内工作完成且合并树验证后使用本轮授权；不包含 release、真实权威切换或付费测试。
