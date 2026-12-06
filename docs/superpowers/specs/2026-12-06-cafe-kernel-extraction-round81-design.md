# Cafe 内核边界与热点收敛（Round 81）

依据 [#319 总纲 v2](2026-12-06-cafe-architecture-master-plan-design.md) 和 [架构路线图](../../specs/2026-12-04-cafe-architecture-roadmap.md)。路线 A、JSONL 事件权威、K0–K4 依赖不变。不改持久格式、协议、授权或 TLS 信任。C/D 未过门之前，不接真实创建、续单、替换或终态写入。

## 目标与选型

目标是让行为规则只有一个所有者，正常运行和重启不靠人清理，更容易接入新入口和运行时，并消除随无关历史增长的请求工作。删一半与局部 100× 是探索目标，不是配额，也不是已实现指标。

考虑过按原顺序逐个优化查询、先做全面性能基线，以及优先拆真实内核边界。选择第三种：先搬确定的规则，再优化归属明确的读取；不把整个 `Daemon` 换个文件名，也不同时改算法和行为。每片验证后再继续，搬测试夹具时不删断言，集中收尾再去掉完全重复的断言。

本轮基线：117 个产品 TS/TSX 文件、42,233 行；`daemon.ts` 9,218 行；`tests/` 295 个跟踪文件、36,527 行（含夹具）。默认套件 281 文件、1,724 通过、2 跳过。原草稿按 `private`/`readonly` 开头计数误把方法计作字段，不作为结构指标。

## 实施切片与门禁

### G1/G2：放好第一条领域边界

新 `domain/` 模块只依赖协议值/类型、同域纯函数和明确允许的纯工具；不持有 `Daemon`、Store、链接、定时器、缓存或时钟。直接 import 具名文件；不为边界增加 barrel、抽象 Store 或通用 DI。轻量源码检查只约束可静态观察的 import，不声称证明纯度。

1. 先搬列表裁剪与记录报告的确定性格式规则，`withClarificationState` 仍在 Daemon 按原时机读事实、清除过期 mirror mark。有无 Web 标签页的派生路径不动。摘要用现有输出与旧格式行测试对账。
2. 抽 `updateMeta` 的状态转移时**保留共享对象的身份**：原适配器取/建对象、写 Map、更新 activity、执行淘汰、登记 creation 的 `knownOrders`，先后顺序不动；规则只在原位置就地改传入对象，不另造对象、不拷贝整个投影。不要冒称是不可变 reducer。报告规则用实参，现有按分支读取的 registry 地址用窄查询，不能提前扫 registry。先用当前代码跑确定性的序列对账（包括旧轮事件、heartbeat、关闭与新轮、共享引用），不是重放全部生产 journal 的替代。真实入口、缓存、重启与发给多 Web 端的证据仍保留。

### G3：关闭选择

先抽已稳定目标集合下的 `maybeClose`：是否有 pending/acked、notice 是否至少有一个目标、是否已收到 final，决定不关 / `done` / `failed`。不把 grace、deadline 或 cancel 合并为一个状态机；它们仍分别写审计事件、处理计时和调用旧终结顺序。保持 notice 无目标时等到 deadline；子单状态影响对外说明而不在此处改变关闭选择。用组合测试和现有真实入口覆盖验证。

### G4：授权证据

只抽不读盘的匹配谓词：owner Host、已接受 final 对源 reply 的匹配、assignment 对 Host/Agent/Thread 的绑定。当前适配器保留短路、缺证据 kind/ID、递归来源检查、老 peer 兼容和 `RpcError` 的 code/message/抛出顺序。不预读一揽子事实、不合并授权入口。对新函数逐项翻转匹配字段；现有 TLS/owner/relay/clarification 验收给出行为对照。复杂澄清证明、历史缺 assignmentId、请求级读复用继续拆片审查。

### G5：高扇出查询先不接产品

同一请求里减少不必要的物化，但不能用无界 SQL `GROUP BY` 代替现有选择器。当前 Thread 与历史 Order 的上限分别是 10,000/10,001，历史选择保留并列时的实际成员；`perf-task-fanout-exact.ts` 已证明换排序就会把 `awaiting_report` 变成 `done`。后续候选须对齐完整/截断/历史三套证据、Root 合并、旧行行为、写放大和重建预算，不添加生产开关，不复用已拒绝的实验分支。

### G6：精确 eventId 点查

以现有 disposable index 的同一签名和预算定位原文，不拿索引当证据。先用于 `findLastEvent` 现有的纯 eventId 匹配点，保留 newest-in-append-order；重复、形态异常、读回或签名不匹配走原扫描。按文件和行数检查 build、追加与失效；不把 `catchUpClarification` 的一次全量去重替换成多次全文件 fallback。Order 级谓词、close、exact result 不能偷换为 eventId。测试分别验证 hit/miss、重复、外部追加、截断/替换、无 LF 尾、畸形与关闭索引的对照。记录真正读出的字节与解析行，冷建索引、超 cap 回退与热命中分开，不承诺请求都不依赖历史。

### G7：SSE 生命周期去重

共享连接计数、幂等清理、close 注册与 ping；保留每路的订阅和重放顺序（Thread 先订阅，global 先重放），以及 Thread 关闭后 `endAfterDrain`、慢消费者 writer 溢出路径。不要在 detach live 时抢先 `writer.close` 丢待冲洗的终帧。两路都测试回放等待期间断开，观察 listener、计数、队列释放；继续跑慢套接字和 exact close 用例。

### G8/G9：减量收尾

导出只做可证明的非公共类型/无引用声明，核对 package exports、re-export、release 和动态入口；未证明重复的 atomic file、错误解析、退避与兼容分支保持不动。夹具搬动保留原 Home/端口复用、TLS 和进程真实观察；既有 `waitFor` 已共用，不把不同超时、返回值的专用等待函数硬合。独立审计确认 `extension-freshness.test.ts` 对纯函数连续执行完全相同的断言，可单独去掉重复一次；保留真实 reconnect 测试和 `processStartedAt` 与 `registeredAt` 的输入对照。记录删除证据，不按文件数交指标。

### G10：验证、集成和后续

按切片跑行为测试、类型检查；独立实现评审后在最终集成树跑全量、Web 类型/隔离构建、离线路由及可运行的安装包冒烟。性能只按固定合成负载的对照（100/10,000/100,000 行，冷建、暖索引、关闭索引分别说明；至少五热样本；测工作量），不是生产 p99。保留提交回退点；本轮授权范围仅所完成的本地合并及普通 push，不包含 release 或数据迁移。维护 roadmap/handoff；#319/#321/#323 不结案，外部台账不读取或写入。

## 独立评审与修订

独立规格评审指出：投影对象身份、activity/淘汰顺序与确定性夹具须明示；关闭选择不能和计时、副作用一并抽象；证据预读会改变短路；全表聚合会改高扇出边界；SSE 两路订阅时机不同。修订为上述可回退的独立切片，并明确 G5 不接产品。另一路独立测试审计确认 waitFor 已在之前合并，及 G9 的可删除断言，未要求移除任何故障边界。
