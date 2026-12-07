# Round 90 执行账本（v7 总纲 · 第一批 A→D 切片）

父设计：[v7 总纲](../specs/2026-12-08-cafe-architecture-master-plan-v7-design.md)（含 §9 独立评审记录）。
用户拍板（2026-12-08）：优先级 性能 > 技术债 > 算法 > 可维护 > 行数；按 A→E；spec 过独立评审；每阶段一笔 commit；完成后 local merge 到 `main` 并 push 一次；必须等人的事项记入 handoff。

| 段 | 内容 | 状态 |
| --- | --- | --- |
| A4 | SQLite 量产 PRAGMA（synchronous=NORMAL / cache / mmap / temp_store） | **完成** `2960f29` |
| A1 | `eventAuthorityMetrics` 移到 `GET /api/metrics`（廉价 metrics 留 health） | **完成** `f2dec2f` |
| A2/A3 | `events_totals` + `origin_seq_max` 触发器增量；`originsOf`/`replicationLag`/`quarantined` O(1) | **完成** `e028da9` |
| B5 | `GET /api/artifacts/orphans` 可达；`/api/events` 先订阅后 replay | **完成** `bef810c` |
| B6 | `team prune --json` 纯净；https scheme；`wait` 退出码文案 | **完成** `d7cf7ed` |
| B4 | `deleteThreads` 文件删除移出事务 | **完成** `6704795` |
| B1/B2 | 探针组泄漏；无 `startedAt` 时 SIGKILL 兜底 | **完成** `bad6d9f` |
| C2 | `OrderQueue` 共享骨架（serve/bridge/session-host） | **完成** `a7b1089` |
| C1 | `orders/routing.ts` 纯决策函数 | **完成** `0b619cb` |
| D5 | 删零调用死方法与死字段 | **完成** `3d71513` |
| D1 | `store/search.ts` 首个领域切片 + `store/core.ts` | **完成**（切片）`49d3134` |
| B3 | worker 环境白名单 | **推迟 → 必须等人** |
| D1 其余 | journal/threads/hosts/recipient 拆分 | **推迟**（core 接口需先枚举） |
| D2/D3/D4 | server/supervisor/cli 拆文件 | **未做**（本轮范围止于 D5+D1 切片） |
| E1 | teams G2/G3 | **未做**（证明不了就停，符合 v6） |
| E2 | `pending_events` 退役 | **留到下一轮**（用户已定） |

## 实测（本机 macOS arm64 / Node 24.22.3）

| 场景 | 改前 | 改后 |
| --- | ---: | ---: |
| `eventsMetrics()` @ 100k 事件 | 175 ms | ~1 ms |
| `replicationLag()` @ 100k | 18.3 ms | ~0.44 ms |
| `originsOf(t)` | — | ~0.009 ms |
| `COUNT(*) events` | 0.014 ms | 0.014 ms（本就不是瓶颈） |

`authority-drill` 11/11；`routing:eval` 67/67。

## 非显然的决定（请重点看）

1. **A1 只移昂贵的一半**：`eventAuthorityMetrics()` 去 `/api/metrics`，其余 metrics 留 health。整移会断 CLI `status --json` 与订阅/存活测试（评审 C1）。
2. **A2 用 SQLite 触发器而不是在每个写路径手写增减**：append/import-upsert/delete 三种变更由 `AFTER INSERT/DELETE/UPDATE` 覆盖，`chars` 沿用 `LENGTH()` 字符语义（CJK 不变）。
3. **空 home 用 kv 标记而非「表非空」**：`eventsTotalsBuilt` 让 `replicationLag()` 区分「无 lag」与「未建表」。
4. **B1 探针 detached + SIGTERM 自我清理**：只杀 `-probePid` 会误杀 daemon 同组（评审 C4），改为 detach。
5. **B2 只在持有活 child 时放行无 `startedAt` 的 SIGKILL**，并二次确认 pgid；`reapStale` 不变。
6. **C1 只抽叶子决策**：`route()` 主体仍依赖 registry/rosters/router；纯函数只覆盖 frontDoor/broadcast/channelFailure/escalation 的 decision 构造。
7. **D1 只做 search 切片**：全部 store 拆分需先列全 core.ts 接口，不是单 commit。

## 必须等人

- **B3 worker 环境白名单**：real runtime（pi/codex/claude）可能依赖 `HOME`/`XDG_*`/模型 API key；需确认可丢集合后再收紧。当前 worker 仍继承 daemon 全量 env（含 `CAFE_TOKEN` 与云凭据），是已知安全债。
- **A4 断电语义**：`synchronous=NORMAL` 已应用；断电时可能丢最后一次 commit（JSONL 为权威、可重导入）。需你确认可接受，或改为 `FULL`。
- **D1 其余拆分 / D2–D4 / E1**：本轮未做，见 handoff。
