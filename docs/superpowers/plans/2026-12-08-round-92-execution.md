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
| C | `store/hosts.ts` / `artifacts.ts` / `agents.ts` / `threads.ts`，调用点改到领域，不留转发 | `98fec18` `…` `60e2a6c` |
| D | `api()` → `ROUTES` 表 + 20 行调度器；`requireOperator` | `b28e231` |
| spec | v9 总纲草稿 | （见 git log） |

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
| `getThread` / `lastSeq` 点读 | 7 / 17 µs | 3.6 / 6.5 µs |

## 非显然的决定

1. **一次性修复的完成标记只在「整轮无错误」时写**：一个读不了的 journal 让那一轮不记完成，下次启动重试；否则那一行会被永久跳过。
2. **只 SET 变了的列**：SQLite 对 `SET col = excluded.col` 一律改写引用该列的索引，不比较新旧值；`threads` 有 11 个二级索引。
3. **语句缓存挂在句柄实例上**而不是包一层代理：测试的语句录制器替换的是实例上的 `prepare`，仍能看到每次调用（否则「稳态 0 次扫描」这类门禁会假通过）。
4. **调度器在处理器没写响应时回落 404**：旧 if 链里分支体不返回会落到末尾的 404（`/api/baristas` 接收任意方法）。
5. **F3（9 个读 `.tsx` 源码的 web 测试）不动**：都是毫秒级静态守卫，不是重复；改写成行为测试要引入 DOM 测试基建，收益不抵成本。

## 必须等人

- 限定范围 worker token（拍板 b）。
- `pending_events` 退役（三 Host 因果乱序用例）；teams G2/G3。
