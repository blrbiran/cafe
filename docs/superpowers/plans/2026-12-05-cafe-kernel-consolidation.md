# Cafe 内核收敛（S1–S3）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 Order/Thread 状态派生从 `Daemon` 的实时路径抽成纯函数 `evolve`，把目标状态机抽成纯转移函数 `transition`，并建立 `EventLog` 窄端口，为后续 SQLite 权威切换做好准备，且不改变任何现有行为。

**Architecture:** 先在 `packages/daemon/src/core/` 建立无 I/O 的纯规则层：`evolve(meta, env, ctx)` 逐字段等价于当前 `updateMeta`；`transition(state, env, input)` 产出新状态与声明式副作用，`track` 只负责执行副作用。随后新增 `storage/event-log.ts` 端口，用 `JsonlEventLog` 适配现有 `Store`，让 `Daemon` 的事件读写走端口。

**Tech Stack:** TypeScript（Node 22.19 type stripping）、Vitest 5、`node:sqlite`、现有 `@cafe/protocol`。

**Spec:** [内核收敛与权威切换](../specs/2026-12-05-cafe-kernel-consolidation-design.md)

## Global Constraints

- 各阶段只做等价性重构；不改变协议、权限、精确历史、UI 文案，不新增产品表或启动迁移。
- 事件权威仍是 JSONL；本计划的 `EventLog` 只增加端口，不替换实现。
- 每个阶段单独提交；提交前跑 `npm run typecheck` 与相关测试，最终跑完整 `npm test`。
- 不合并 `round-65-event-index`、`round-70-child-facts-experiment`。
- 常量保持不变：`MAX_META_REPLIES=50`、`MAX_META_DECLINES=50`、`MAX_META_ATTACHMENTS=50`、`REPORT_META_CHARS=4000`、`REPORT_META_CHARS`、`CONTENT_ACTIVITY_EVENTS` 集合、`MAX_EARLIER_ADDRESSES`。
- 派生字段（`followupOutcome`、`mirror`、`clarification.state/expiredReason`、`taskStatus` 等）不进入 `evolve`；它们仍在读取时投影。

## Review Focus

1. 一条真实 journal 重放出的 meta 与当前持久化 meta 必须逐字段相等；任何不等价都是回归，不是"测试太严"。
2. 取消、替换（replaced）、澄清（clarification）与 `awaitingOwner`/`auditOnly` 的最终回复不得因抽取而改变归属或状态。
3. 侧副作用的顺序必须保持：`clearTimer` 先于 `arm*`，`emit` 先于 `close`，`dispatch` 只在单播回退时发生。
4. 重放路径不得执行任何副作用（定时器、投递、写事件），只折叠状态。
5. 端口层不得泄漏 SQL 或可任写的数据库句柄；`offset`/`file` 语义必须保持可解释。

---

## File Structure

| 文件 | 职责 |
| --- | --- |
| `packages/daemon/src/core/evolve.ts`（新建） | 纯 `evolve`：由一条事件得到新的 `ThreadMeta` |
| `packages/daemon/src/core/targets.ts`（新建） | 纯 `transition` / `onDeadline` / `onGraceExpiry` 与副作用类型 |
| `packages/daemon/src/core/eligibility.ts`（新建，内容迁自 `event-preparation.ts`） | 事件资格与关闭后许可 |
| `packages/daemon/src/core/index.ts`（新建） | 纯规则层出口 |
| `packages/daemon/src/storage/event-log.ts`（新建） | `EventLog` 端口类型 |
| `packages/daemon/src/storage/jsonl-event-log.ts`（新建） | `JsonlEventLog`：委托现有 `Store` |
| `packages/daemon/src/daemon.ts`（修改） | `updateMeta`/`track` 委托；事件读写走端口 |
| `packages/daemon/src/event-preparation.ts`（保留为薄再导出） | 兼容既有 import |
| `tests/core-evolve-equivalence.test.ts`（新建） | 差分：journal 重放 == 持久 meta |
| `tests/core-targets.test.ts`（新建） | 目标状态转移表 |
| `tests/event-log-port.test.ts`（新建） | JSONL 端口与 Store 行为一致 |

---

### Task 0: 提交方案与计划

**Files:**
- Create: `docs/superpowers/specs/2026-12-05-cafe-kernel-consolidation-design.md`（已写）
- Create: `docs/superpowers/plans/2026-12-05-cafe-kernel-consolidation.md`（本文件）

- [ ] **Step 1: 提交**

```bash
git add docs/superpowers/specs/2026-12-05-cafe-kernel-consolidation-design.md docs/superpowers/plans/2026-12-05-cafe-kernel-consolidation.md
git commit -m "docs(architecture): adopt kernel-first consolidation and authority cutover"
```

---

### Task 1: `core/evolve` 与差分等价测试

**Files:**
- Create: `packages/daemon/src/core/evolve.ts`
- Create: `packages/daemon/src/core/eligibility.ts`（迁入 `event-preparation.ts` 内容）
- Create: `packages/daemon/src/core/index.ts`
- Modify: `packages/daemon/src/daemon.ts:6603-6763`（`updateMeta` 委托）
- Modify: `packages/daemon/src/event-preparation.ts`（薄再导出）
- Test: `tests/core-evolve-equivalence.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface EvolveContext {
    addressOf(agentId: string): string | undefined;
    threadFile(threadId: string, createdAt: number): string;
  }
  export function evolve(meta: ThreadMeta | undefined, env: ThreadEnvelope, ctx: EvolveContext): ThreadMeta | undefined;
  ```
  `evolve` 在传入 `meta` 上就地更新并返回同一对象（与当前 `updateMeta` 一致，避免每事件克隆 1.6 KB）。
- Consumes: `ThreadMeta`、`ThreadEnvelope`、`orderReplyView`、`recordedAddresses`、`pushBounded`、`summarize`。

- [ ] **Step 1: 写差分测试（RED）**

`tests/core-evolve-equivalence.test.ts` 使用 `startDaemon` 与 `barista` 生成本地 journal，覆盖：
单播创建/路由/投递/确认/回复/关闭；follow-up 第二轮；decline 与 grace skip；澄清（`needsHuman` + ack + 回答）；
replaced；`order.reported`；取消；override；`subthread.closed`。

对每个 Thread：从 `store.readEvents(meta.file)` 顺序折叠 `evolve(acc, env, ctx)`，与 `store.getThread(threadId)` 深比较。
比较前用 `normalize(meta)` 删除 `followupOutcome`、`mirror`，并把 `clarification` 缩为 `{ orderId, question, acknowledged }`。
`ctx.addressOf` 取自测试中注册的 Agent 地址；`ctx.threadFile` 等价于 `store.threadFile`。

```ts
it("replays a journal into exactly the persisted ThreadMeta", async () => {
  const { home, addr, stop } = await startDaemon("evolve-equiv");
  // ... scripted Orders (unicast, follow-up, decline+skip, clarification, replaced, report, cancel, override)
  const store = new Store(home);
  for (const meta of store.listThreads(1000)) {
    const replayed = store.readEvents(meta.file).reduce<ThreadMeta | undefined>(
      (acc, env) => evolve(acc, env, ctx), undefined);
    expect(normalize(replayed)).toEqual(normalize(store.getThread(meta.threadId)));
  }
  await stop();
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/core-evolve-equivalence.test.ts`
Expected: FAIL，`Cannot find module .../core/evolve.ts`。

- [ ] **Step 3: 实现 `core/evolve.ts`**

把 `daemon.ts:6603-6763` 的 `updateMeta` 主体逐行搬入，改为读取 `ctx.addressOf` / `ctx.threadFile`，
把 `this.finalReportOf(...)` 换成同签名的纯助手 `finalReportOf(env, ev, afterCancel, address?)`（常量 `REPORT_META_CHARS` 一并迁入 `core/`）。
不得省略任何一个字段或分支；不得改变 bounds、首轮标题、每轮重置、`order.replaced`、`order.reported` 的处理。

- [ ] **Step 4: 运行差分测试**

Run: `npx vitest run tests/core-evolve-equivalence.test.ts`
Expected: PASS。若失败，修 `evolve` 而不是放宽 `normalize`。

- [ ] **Step 5: 让 `Daemon.updateMeta` 委托**

`private updateMeta(env)` 改为：
```ts
const meta = evolve(this.metas.get(env.threadId) ?? this.store.getThread(env.threadId), env, {
  addressOf: (id) => this.registry.get(id)?.address,
  threadFile: (t, c) => this.store.threadFile(t, c),
});
if (meta) { this.metas.set(env.threadId, meta); this.evictCaches(); }
return meta;
```
`this.knownOrders.set(...)` 仍在 delegate 之后由 `updateMeta` 负责（保留原位置语义），或在 `evolve` 之外显式执行；两者等价，选后者以保持 `evolve` 无共享状态。

- [ ] **Step 6: 跑相关测试与 typecheck**

Run: `npm run typecheck && npx vitest run tests/core-evolve-equivalence.test.ts tests/followup-outcome.test.ts tests/followup-outcome-recovery.test.ts tests/reply-entry.test.ts tests/after-cancel-page.test.ts`
Expected: 全部 PASS。

- [ ] **Step 7: 提交**

```bash
git add packages/daemon/src/core packages/daemon/src/daemon.ts packages/daemon/src/event-preparation.ts tests/core-evolve-equivalence.test.ts
git commit -m "refactor(core): extract pure Thread projection as evolve() with differential equivalence test"
```

---

### Task 2: `core/targets` 纯状态机

**Files:**
- Create: `packages/daemon/src/core/targets.ts`
- Modify: `packages/daemon/src/daemon.ts:5425-5580`（`track`、`maybeClose`、`finishGrace`、`finishOnDeadline`、`targetFailed`）
- Test: `tests/core-targets.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type TargetPhase = "pending" | "acked" | "done" | "failed";
  export interface MachineState {
    status: "open" | "done" | "failed" | "cancelled";
    replied: boolean;
    targets: Record<string, TargetPhase>;
    candidates: string[];
    lastProgressAt?: number;
    graceArmed: boolean;
    hardDeadlineAt?: number;
  }
  export interface MachineInput {
    kind: Order["kind"];
    collect?: Order["collect"];
    mode?: DeliveryMode;
    clarificationRecipient?: { id: string; host: string };
    fromHost: string;
  }
  export type MachineEffect =
    | { type: "clearTimer"; agentId: string }
    | { type: "armHeartbeat"; agentId: string }
    | { type: "armDeadline" }
    | { type: "armGrace" }
    | { type: "dispatch"; agentId: string }
    | { type: "emit"; event: ThreadEventBody }
    | { type: "close"; status: "done" | "failed" | "cancelled" };

  export function transition(state: MachineState, env: ThreadEnvelope, input: MachineInput): { state: MachineState; effects: MachineEffect[] };
  export function onDeadline(state: MachineState, input: MachineInput, now: number): { state: MachineState; effects: MachineEffect[] };
  export function onGraceExpiry(state: MachineState, input: MachineInput): { state: MachineState; effects: MachineEffect[] };
  ```
- Consumes: `orderReplyView`、`ThreadEventBody`。

- [ ] **Step 1: 写状态转移表测试（RED）**

`tests/core-targets.test.ts` 覆盖以下断言（每条一个 `it`）：
1. `order.acked` 把 pending 置 acked，并产生 `armHeartbeat`、`armDeadline`，更新 `lastProgressAt`。
2. acked 状态下收到 heartbeat 重新 `armHeartbeat`/`armDeadline`；pending 状态下 heartbeat 无变化。
3. final reply 把目标置 done、`replied=true`，产生 `clearTimer`，并在多播且仍有 pending 且 `collect!=="all"` 时产生 `armGrace`。
4. 单播 decline 且有下一候选：产生 `dispatch(next)`，不 close。
5. 单播 decline 且无候选：产生 `close failed`（仅当无人回复）。
6. 全部目标终态且有人回复：`close done`。
7. `order.closed` 的迟到答案不改变状态（本函数不处理该事件类型）。
8. `order.failed` 对非终态目标置 failed；单播且有下一候选则 dispatch，否则 close。
9. notice 在所有目标不再 pending/acked 时 close done；notice 无目标时不 close。
10. `clarificationRecipient` 过滤：事件 agentId/host 不匹配时状态不变、无 effect。
11. `onGraceExpiry`：剩余 pending/acked 置 done，每个产生 `emit` skipped decline，然后按是否有人回复 close。
12. `onDeadline`：`collect: all` 时剩余置 done 并 emit skipped；否则置 failed 并 emit failed；随后 close。
13. deadline reason 选择：有 `hardDeadlineAt` 且已过 → `deadline_hard`，显式 `deadlineMs` → `deadline`，否则 `deadline_idle`。

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/core-targets.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 `core/targets.ts`**

按当前 `track`/`maybeClose`/`finishGrace`/`finishOnDeadline`/`targetFailed` 的判定顺序逐条搬移。
状态以不可变方式更新（返回新对象、复制 `targets`），便于测试与重放；副作用只描述不执行。

- [ ] **Step 4: 运行单元测试**

Run: `npx vitest run tests/core-targets.test.ts`
Expected: PASS。

- [ ] **Step 5: `Daemon.track` 改为执行副作用**

```ts
private track(env: ThreadEnvelope): void {
  const t = this.tracking.get(env.orderId);
  if (!t || t.status !== "open") return;
  const before = machineState(t);
  const { state, effects } = transition(before, env, machineInput(t));
  applyMachineState(t, state);
  for (const e of effects) this.runEffect(t, e);
}
```
`runEffect` 把 `clearTimer/armHeartbeat/armDeadline/armGrace/dispatch/emit/close` 映射到现有方法；
`emit` 调用 `this.emitEvent(t.order, effect.event, { skipTrack: true })`；`close` 调用 `this.close(t, status)`。
`armAck` 与 `resumeReplacementDispatch` 仍由 `dispatch` 路径负责，不进入纯函数。

- [ ] **Step 6: 跑行为回归**

Run: `npm run typecheck && npx vitest run tests/routing-grace.test.ts tests/collect-all.test.ts tests/deadline-progress.test.ts tests/cancel-cascade.test.ts tests/until-closed.test.ts tests/clarification-restart.test.ts tests/order-authority-baseline.test.ts tests/followup-recovery.test.ts`
Expected: 全部 PASS。

- [ ] **Step 7: 提交**

```bash
git add packages/daemon/src/core/targets.ts packages/daemon/src/daemon.ts tests/core-targets.test.ts
git commit -m "refactor(core): extract pure target state machine and execute its effects in the daemon"
```

---

### Task 3: `EventLog` 端口

**Files:**
- Create: `packages/daemon/src/storage/event-log.ts`
- Create: `packages/daemon/src/storage/jsonl-event-log.ts`
- Modify: `packages/daemon/src/daemon.ts`（事件读写改走端口）
- Test: `tests/event-log-port.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface PageCursor { beforeEventId?: string; heartbeats?: boolean; }
  export interface EventLog {
    append(env: ThreadEnvelope): { offset: number; bytes: number };
    readOrder(threadId: string, orderId: string): ThreadEnvelope[];
    readPage(threadId: string, cursor: PageCursor): { events: ThreadEnvelope[]; hasMore: boolean; hiddenHeartbeats: number };
    readAfter(threadId: string, eventId: string, max: number): { events: ThreadEnvelope[]; found: boolean };
    readFromOffset(threadId: string, offset: number, maxBytes: number, maxEvents: number): { events: ThreadEnvelope[]; offset: number; fileSize: number };
    findLast(threadId: string, match: (env: ThreadEnvelope) => boolean): ThreadEnvelope | undefined;
    journalSize(threadId: string): number;
    threadFile(threadId: string, createdAt: number): string;
  }
  ```
  端口以 `threadId` 为键；`file` 的暴露只通过 `threadFile`，其余方法不接收路径。
- Consumes: `Store`（`readOrderEvents`、`readEventsPage`、`readEventsAfter`、`readEventsFromOffset`、`findLastEvent`、`journalSize`、`appendEvent`、`threadFile`）。

- [ ] **Step 1: 写端口一致性测试（RED）**

`tests/event-log-port.test.ts`：对一个写入若干事件的 Thread，断言 `JsonlEventLog` 与直接 `Store` 调用返回相同结果
（`readOrder`、`readPage` 含 `before` 分页与 heartbeat 过滤、`readAfter` 命中/未命中、`readFromOffset` 的
`offset/fileSize`、`findLast`、`journalSize`）。

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/event-log-port.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现端口与 `JsonlEventLog`**

`JsonlEventLog` 构造接收 `{ store: Store }`，每个方法做一次委托；`append` 通过 `store.getThread` 或内部映射解析 `file`
（调用方已持有 `ThreadMeta` 时用显式 `file` 参数的重载，二者选一并写进签名）。

- [ ] **Step 4: 让 `Daemon` 持有端口并改调用点**

在 `Daemon` 构造中 `this.eventLog = new JsonlEventLog({ store: this.store })`；把 `recordEvent`、`recover`、
`thread`、`closingEvent`、`recordRelayProof`、`replayAssignmentEvents`、`backfill*` 中直接调用
`this.store.readOrderEvents/readEventsPage/...` 的地方换成端口调用。`appendEvent` 仍经 `Daemon.appendEvent`
（它负责统计），内部改走端口。

- [ ] **Step 5: 跑测试**

Run: `npm run typecheck && npx vitest run tests/event-log-port.test.ts tests/store.test.ts tests/thread-paging.test.ts tests/after-cancel-page.test.ts tests/order-authority-baseline.test.ts`
Expected: 全部 PASS。

- [ ] **Step 6: 提交**

```bash
git add packages/daemon/src/storage packages/daemon/src/daemon.ts tests/event-log-port.test.ts
git commit -m "refactor(storage): introduce EventLog port with a JSONL implementation"
```

---

### Task 4: 纯规则层出口与文档

**Files:**
- Modify: `packages/daemon/src/core/index.ts`
- Create: `docs/superpowers/specs/2026-12-05-kernel-consolidation-status.md`
- Modify: `docs/specs/2026-12-04-cafe-architecture-roadmap.md`

- [ ] **Step 1: 统一出口**

`core/index.ts` 导出 `evolve`、`evolve*` 类型、`transition/onDeadline/onGraceExpiry` 与机器类型、
`allowsEventAfterClose`、`prepareEventDisposition`。`event-preparation.ts` 改为 `export * from "./core/eligibility.ts"`。

- [ ] **Step 2: 记录本轮状态**

`2026-12-05-kernel-consolidation-status.md` 写：交付了什么、等价性测试覆盖哪些场景、未做的 S4–S7、以及已知边界。
roadmap 追加一段 "S1–S3 已验证增量"，指向本 spec 与状态文档。

- [ ] **Step 3: 全量验证**

Run: `npm run typecheck && npm test`
Expected: 全绿（0 failed）。

- [ ] **Step 4: 提交**

```bash
git add packages/daemon/src/core docs/superpowers/specs/2026-12-05-kernel-consolidation-status.md docs/specs/2026-12-04-cafe-architecture-roadmap.md
git commit -m "docs(architecture): record S1-S3 kernel consolidation status"
```

---

## 后续计划（不在本计划任务内，写入 handoff）

- S4：`SqliteEventLog` 候选，事件/关键投影/outbox 单事务，进程中断与断电演练。
- S5：迁移导入器、核对器、隔离演练；人工门禁。
- S6：断代切换与旧路径退场。
- 另需独立的 `query` 与 `roster` 模块切分计划，避免与存储切换互相阻塞。