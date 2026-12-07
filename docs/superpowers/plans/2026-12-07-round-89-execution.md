# Round 89 执行账本（v6 总纲 · 第二批）

父设计：[v6 总纲](../specs/2026-12-07-cafe-architecture-master-plan-v6-design.md)（已过独立评审）。
用户拍板（2026-12-07）：按 A→F 顺序执行；每段一笔本地 commit；全部完成后 local merge 到 `main` 并 push 一次；必须等人的事项记录到 handoff。

| 段 | 内容 | 状态 |
| --- | --- | --- |
| A1 | `doctor()` 写副作用时序断言 | |
| A2 | Order 计时器所有权断言 | |
| B | P1.4 `src/health.ts`（只读视图抽取） | |
| C | P1.5 `src/orders/shell.ts`（OrderShell） | |
| D | P2 游标复制（`threadEventsSince` + `pullThread` + 三链路） | |
| E | P3 G1 `roster-store` | |
| F | 收尾：全量验证、生产重启、handoff、v7 候选 | |

## 基线

- 起点 `4b8ce96`（`main`），全量测试基线见下（后台运行中）。
- 产品 43,732 行 / 测试 295 文件 / `daemon.ts` 8,542 行。

## 执行记录
