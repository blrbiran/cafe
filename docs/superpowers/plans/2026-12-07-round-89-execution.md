# Round 89 执行账本（v6 总纲 · 第二批）

父设计：[v6 总纲](../specs/2026-12-07-cafe-architecture-master-plan-v6-design.md)（已过独立评审，含 §9 评审记录）。
用户拍板（2026-12-07）：按 A→F 顺序执行；每段一笔本地 commit；全部完成后 local merge 到 `main` 并 push 一次；必须等人的事项记录到 handoff。

| 段 | 内容 | 状态 |
| --- | --- | --- |
| A1 | `doctor()` 写副作用时序断言 | **完成**（`tests/doctor-write-effects.test.ts`，4 条） |
| A2 | Order 计时器所有权断言 | **完成**（`tests/order-shell-timers.test.ts`，3 条） |
| B | P1.4 `src/health.ts`（只读视图抽取） | **完成**（`tests/health-view.test.ts`，6 条） |
| C | P1.5 `src/orders/shell.ts`（OrderShell） | **完成** |
| D | P2 游标复制（`threadEventsSince` + pull + 三链路） | **完成**（`tests/replication-cursor.test.ts`，4 条） |
| E | P3 G1 `teams/roster-store.ts` | **完成**（停在 G1，G2/G3 需要等价证明） |
| F | 收尾：全量验证、生产重启、handoff | **完成** |

## 基线

- 起点 `4b8ce96`（`main`）：全量 294 文件 / 1,826 通过 / 2 跳过。
- 产品 43,732 行（packages，去测试）/ `daemon.ts` 8,542 行。

## 执行记录

### A · 先补断言

`doctor()` 是读，但它也写：刷新自身 daemon 记录、忘掉超时 refusal 及其独占记录、丢 set-aside 标记。
三条断言在现实现上先绿，作为 B 段搬移的控制臂。shell 同理：`stop()` 清空全部计时器，
`recover()` 不重装 grace（grace 是 live 转移，journal 装不下）。

### B · `src/health.ts`

`doctor()` 改成「收集快照 → 纯视图」：`machineChecks(snapshot)` / `tlsCheck(snapshot, now)`。
写副作用留在 daemon，且在快照之前。检查顺序与文案由不启 Daemon 的单测钉住。

### C · `src/orders/shell.ts`

`OrderShell<T extends ShellTracking>` 拥有 timers/deadline/grace；`input()` 唯一入口；
`armFromState` 从 `reduceArmFromState` 取租约。Daemon 通过 `OrderShellDeps` 注入 effect 的含义，
自身不再持有任何 Order 计时器逻辑。`host-assignment-relay` 的 spy 接缝移到 `daemon.orders.armAck`。

### D · P2 游标复制

实现与三个非显然决定：

1. **k 路归并**：跨 origin 的页按 `at` 归并后再应用。逐个 origin 排空会让 owner 的 `order.closed`
   先于 recipient 的 `order.replied` 落地，被 close-order 规则丢弃（实测复现后用归并修掉）。
2. **游标随消费前进**：合法跳过的事件（close-order、staged）仍占位置；不前进就永远重试。
3. **`thread/replication-state`**：丢掉的实时 push 在本地不留痕，只有对端能回答「它还多什么」。

补了 2 秒重试循环，覆盖「重连瞬间对端尚未就绪」。`ordered-replication-v1` 移回 `CURRENT_FEATURES`。

### E · P3 G1

`teams/roster-store.ts`：`rosterKey` / `teamContentHash` / `persistRosterFile` / `rosterSupersedes` /
`rosterCursor` / `releaseRosterPins` / `tombstoneOf`。两条写路径（`team/upsert`、durable CAS）共用。
G2/G3 不做：三处 join 的等价证明现有测试给不出。

## 实测（本机 macOS arm64 / Node 24.22.3）

| 场景 | 1k | 10k | 100k |
| --- | ---: | ---: | ---: |
| append | 0.292 ms | 0.294 ms | **0.335 ms** |
| `readOrderClose` | 0.026 ms | 0.025 ms | **0.031 ms** |
| 首页 | 0.104 ms | 0.098 ms | 0.101 ms |
| 冷开 + 首页 | 0.127 ms | 0.125 ms | 0.139 ms |

`listThreads(200)` @ 20k Thread 0.324 ms；`channelStats` @ 20k 0.013 ms。

## 账本（如实）

| 项 | 变化 |
| --- | --- |
| `daemon.ts` | 8,542 → 8,483（−59） |
| 新增模块 | `health.ts` 227 + `orders/shell.ts` 202 + `replication.ts` 164 + `teams/roster-store.ts` 93 |
| 测试 | +4 文件（doctor-write-effects 4、order-shell-timers 3、health-view 6、replication-cursor 4） |
| 全量 | 294 → **298 文件**；1,826 → **1,843 通过** |

搬移为主，净减很小。本轮买的是结构、一份实现、可证明的复制语义，不是行数。
