# Round 92 执行账本（v9 总纲 · 读路径/扇出/启动 + B1/C/D + daemon.ts 首批服务）

父设计：[v9 总纲](../specs/2026-12-08-cafe-architecture-master-plan-v9-design.md)（§9 是独立评审记录与采纳）。
用户拍板（2026-12-08，第三轮）：按 0→7 顺序做；worker 默认继承完整开发环境；限定范围 token 暂不改；spec 过独立评审再实现；每阶段一笔 commit；最后 local merge 到 `main` 并 push。

## 已完成

| 段 | 内容 | Commit |
| --- | --- | --- |
| 0 | 用 HEAD 重启本机 Root：`/api/health` ok，`/api/metrics` 与重启前一致（14 Thread / 77 事件，exportLag 0，quarantined 0） | — |
| 1 | `scripts/perf-read.ts`：snapshot / 列表 / full=1 / 扇出 / 重启+RSS 的进程内基线 | P1 一并提交 |
| P1 | 启动分页走 `threads_terminal_created`；一次性修复按 home 记完成 | `6e6f6c0` |
| B1 | `threadView(meta, clip)` 唯一出站视图；修 `full=1` 报告被裁剪 | `dd5777f` |
| P3 | 发布时编码一次，所有接收者共用；peer 反向订阅索引 | `e58088f` |
| P4 | 语句缓存；`putThread` 一事务 + 只 SET 变了的列；`tx()`；`importPage` 提交后工作移出事务 | `33ef5fb` |
| C | `store/hosts.ts` / `artifacts.ts` / `agents.ts` / `threads.ts`，调用点改到领域，不留转发 | `98fec18` `1f389b2` `acb9cd0` `60e2a6c` |
| D | `api()` → `ROUTES` 表 + 20 行调度器；`requireOperator` | `b28e231` |
| spec | v9 总纲草稿 → 独立评审（1 CRITICAL / 6 IMPORTANT / 7 MINOR，全部采纳，见 spec §9） | `87b1e22` `78d198c` |
| E1 | `proc/worker-env.ts`：三处手写 env → 三个纯函数，行为不变 | `f1739e9` |
| C+ | `store/replication.ts`、`store/principals.ts`；`parseEnvelope`/行解码移到 `store/core.ts` | `1911895` `163a4ca` |
| 评审 MINOR | LRU 语句缓存、`tx` 体不得吞异常、`startupRepairs` 降级说明、`CAFE_TOKEN` 不外漏用例、`PUT /api/baristas` 404 用例 | `78d198c` |
| S3 | `services/routing-hints.ts`（`daemon.hints`）；`services/` 架构边界门禁 | `305a518` |
| S1 | `services/observer-digest.ts`（`daemon.digests`）；依赖为调用时闭包（评审 C1） | `c6f51bc` |
| S2 | `services/retention.ts`（`daemon.retention`）：搜索、回填（计时器由 `stop()` 清理，评审 M1）、prune 计时器；删除组合留 Daemon，`deleteThread`/`prune` 两份已漂移的删除序列 → `removeThreads()` | `944fffb` |
| C++ | `store/owner-delivery.ts`、`store/pending.ts`；`pending_events` 依赖查询加表达式索引（每个 created/assigned/delivered/replied 事件都会问） | `3925a6c` |
| S4 | 实测耦合 33 种外部成员 > 上限 15：不搬，按职责重新划分为 registry 发布 / 主机网络操作 / 命名三块（spec §4.2） | `b0ca982` |
| CLI 启动 | 不再加载 `@cafe/daemon` 整包；重模块在命令内懒加载；`defaultExtensionPath/defaultCliBin` → 轻量 `paths.ts` | `c1d1033` |
| E2 | 第二次独立评审（2 CRITICAL，spec §9.1）→ ①全命令树帮助快照 ②就位搬移 ③`cli/context.ts`（`initEntry` 注入入口、`jsonOut` 访问器）④13 个 `cli/groups/*.ts`；`main.ts` 3,173 → 124 行 | `9bbdc67` `8bd9b74` `d44e872` |
| S4a | registry 发布无状态 → 纯函数进 `registry.ts`；`broadcastDelta` 按发布类过滤+编码一次 | `069c86a` |
| S5a | `services/roster-cas.ts`（`daemon.rosterCas`） | `7a91b77` |
| S5b | `teams/resolution.ts`（`TeamView` 快照）；修 loose roster 别名写入 | `9bffec8` |
| 债务 | 166 处未用声明清零，`noUnusedLocals` 入门禁 | `91ba039` |
| 脚本 | scripts 入 typecheck；修 5 个坏脚本；删 3 个无引用导出 | `e43eea5` |
| supervisor | `proc/runtime-probe.ts`、`teams/write-scope.ts`、`proc/process-group.ts`；`defaultProbeScript` → `paths.ts` | `048c407` |
| C+++ | `store.search.*`，去 7 个转发 | `1662063` |
| T1 | Root 侧 roster CAS 判定 → 纯函数 `planRosterAck`（6 个单测） | `80ca39b` |
| T2 | `services/roster-book.ts`（`daemon.rosterBook`）：记录 Map、`teams.json`、loaded 标记 | `c181cec` |
| 卫生 | 删 17 处孤立单行 JSDoc；16 处多行块挂回原声明（含 `Daemon` 类说明）；`doc-comment-hygiene` 门禁 | `4f34525` `a5908bf` |
| S6-纯 | 主机地址/TLS pin 释放规则纯函数化；`dialAddress()` 去重 | `ea2ed76` |
| 纯 | `orders/relay-proof.ts`（`verifyRelayProof`、`assignmentHash`） | `03f09f3` |
| 修 | 换 Root 后旧 uplink 仍派发帧；确定性回归用例（`4ff0acb` 的说明误称是 flake 根因） | `4ff0acb` `1722622` |
| 修 | team-sessions 偶发失败真根因：测试断线被 v4-10 Root 地址回落恢复；断线期间钉住 `rootCandidates`。修前 3/12、5/12，修后 24/24 | `4bd0cec` |
| S6 spec | v9 §4.4 依赖清单与切片 → 独立评审（0 C / 6 I / 4 M，全部采纳） | `42a7db0` |
| S6a | `services/root-addresses.ts`（`daemon.rootAddresses`） | `68ad3db` |
| S6b | `services/link-table.ts`（`daemon.linkTable`）；5 个测试文件改到服务 API | `a88b2fd` |
| P99 | `scripts/perf-p99.ts`（三 Host 端到端 p50/p95/p99；`--profile` 只录测量窗口） | `d78a137` `1bbb71d` |
| I/O | `journal-append.ts` 追加句柄缓存（微基准 -40%；端到端 A/B 无可测差异，如实记录）；50 次追加 1 次打开门禁 | `d78a137` 及其后的门禁 commit |
| 拍板 2 | 手动 `setRoot` 走完整断开流程（`uplinkLost()` 共用） | `8efd83e` |
| 拍板 3 | 三 Host 因果乱序门禁用例（TLS）；G2 成员↔agent 一次索引 + 500 组性质等价测试 | `d1d9df7`、`955eba4` |
| 拍板 1 | worker 无 token、不继承身份变量；spec 经独立安全评审（卫生非隔离） | `8b03ef0` |
| 全量（第六批后） | 322 文件 / 1,926 通过 / 2 跳过；typecheck（含 scripts）；`test:release` 19/19 | — |
| 全量（第五批后） | 319 文件 / 1,918 通过 / 2 跳过；typecheck（含 scripts）；routing:eval 67/67；Web build；authority-drill 11/11；`test:release` 19/19 | — |
| 全量（第四批后） | 317 文件 / 1,909 通过 / 2 跳过；typecheck（含 scripts）；routing:eval 67/67；Web build；authority-drill 11/11；`test:release` 19/19 | — |
| 全量（第三批后） | 313 文件 / 1,898 通过 / 2 跳过；typecheck（含 scripts）；routing:eval 67/67；Web check+build；authority-drill 11/11；`test:release` 19/19 | — |
| 全量（第二批后） | 312 文件 / 1,892 通过 / 2 跳过，零失败、零 unhandled；typecheck 干净；routing:eval 67/67；Web check；authority-drill 11/11；`test:release` 19/19 | — |

## 行数账本（如实：搬移不计减量）

| 文件 | 本轮前 | 本轮后 |
| --- | ---: | ---: |
| `store.ts` | 2,857 | 1,693（另有 10 个领域文件） |
| `daemon.ts` | 8,568 | 7,728（另有 7 个服务、`teams/resolution.ts` 142 行） |
| `supervisor.ts` | 2,099 | 1,781（另有 3 个纯模块） |
| `cli/main.ts` | 3,173 | 124（另有 `context.ts` 与 13 个组文件） |
| `server.ts` | 1,458 | ≈1,560（路由表语法略长；`api()` 本身 20 行） |

真实去重：14 处事务模板 → `tx()`；4 份行映射 → 1；4 份 operator 检查 → `requireOperator`；2 个手写语句缓存 → 0；`api()` 的 69 分支 if 链 → 表；3 处 env 组装 → 3 个纯函数。

## 实测（本机 macOS arm64 / Node 24，`scripts/perf-read.ts`，种子 meta ≈10 KB/行）

| 场景 | 改前 | 改后 |
| --- | ---: | ---: |
| 重启 @20,000 Thread | 4,387 ms | **936 ms** |
| 重启 @2,000 Thread | 306 ms | 117 ms |
| `/api/snapshot`（200 行） | 35.6 ms | 23.1 ms |
| `/api/threads?limit=200` | 34.9 ms | 21.5 ms |
| `full=1` 频道页（50 行） | 11.3 ms | 7.6 ms |
| 1 事件 → 100 标签 + 100 订阅者 | 0.89 ms | 0.04–0.05 ms |
| `putThread` 稳态 @2,000 | ≈290 µs | ≈77 µs |
| `cafe --version`（源码运行，测试与开发的每次子进程） | 0.25 s | 0.16 s |
| `getThread` / `lastSeq` 点读 | 7 / 17 µs | 3.6 / 6.5 µs |

## 非显然的决定

1. **一次性修复的完成标记只在「整轮无错误」时写**：一个读不了的 journal 让那一轮不记完成，下次启动重试；否则那一行会被永久跳过。
2. **只 SET 变了的列**：SQLite 对 `SET col = excluded.col` 一律改写引用该列的索引，不比较新旧值；`threads` 有 11 个二级索引。
3. **语句缓存挂在句柄实例上**而不是包一层代理：测试的语句录制器替换的是实例上的 `prepare`，仍能看到每次调用（否则「稳态 0 次扫描」这类门禁会假通过）。
4. **调度器在处理器没写响应时回落 404**：旧 if 链里分支体不返回会落到末尾的 404（`/api/baristas` 接收任意方法）。
5. **F3（9 个读 `.tsx` 源码的 web 测试）不动**：都是毫秒级静态守卫，不是重复；改写成行为测试要引入 DOM 测试基建，收益不抵成本。

## 已知不稳定

- ~~`team-sessions`「disconnect before closure: true」~~ 已定根因并修复（第四批）：`setRoot` 到死地址后 Host 按 `rootCandidates` 回落到上次可用的 Root，负载下 child 关闭晚于重连。CPU 占满 + 12 路并行：修前 3/12、5/12 失败，修后 24/24 通过。

## 必须等人

- 限定范围 worker token（拍板 b）。
- `pending_events` 退役（三 Host 因果乱序用例）；teams G2/G3。
