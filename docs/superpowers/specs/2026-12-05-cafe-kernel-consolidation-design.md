# Cafe #319：内核收敛与权威切换（方案）

状态：用户已选定路线 A（内核先行，最后一次断代切换权威）。本文是目标方案，不改变当前运行时行为；
各阶段按独立门禁交付。关联 #321（Order 存储切片）、#323（恢复与查询）、#325/#327（域与测试）、
#328/#329/#330（传输、适配与视图）。

## 1. 结论先行

Cafe 的问题不是缺功能，而是**同一条规则有两份实现**：实时路径（`updateMeta` / `track`）和重放路径
（`applyFollowupEvent` / `recover`）各自维护 Order 与 Thread 的状态机，事件类型字面量散落 424 处、
`case "order.*"` 72 处。这带来规则漂移、恢复语义难以证明、以及每次加功能都要改多处，是体量和稳定性的
共同根因。

方案把系统切成七个模块，其中最核心的是 `core`：一个**纯函数域层**，以「显式输入 → 新状态 + 声明式
副作用」的形式实现 Order 生命周期、路由决策、目标状态与 Thread 投影。实时处理与重放都调用同一组函数；
重放只重建状态并按当前持久证据重新协调，绝不重新执行历史副作用。存储方面定义窄端口 `EventLog`，
先在端口后跑诊断，再把实现从 JSONL 换成单 SQLite WAL 权威库（事件、关键投影、outbox 同事务），
JSONL 降为导入源与异步审计导出。权威切换是一次性协议断代，放在人工门禁之后，并且只支持向前修复。

明确不承诺：代码减半与端到端 100× 是探索目标，不是验收数字。可验收的是本文明列的工作量预算、
等价性测试、以及同持久等级下的性能矩阵。

## 2. 现状证据（本机实测，2026-12-05）

- `packages/daemon/src/daemon.ts`：9,069 行、约 370 个成员。Order 创建/路由/投递/跟踪/关闭、恢复、
  名册、TLS、查询、附件、搜索全部在这一个类里。`createOrderInner` 312 行、`bindAgentMethods` 300 行。
- 状态派生双实现：实时 `updateMeta()`（约 160 行）与重放 `applyFollowupEvent()` + `projectFollowupEvent()`；
  两者都要理解全部事件类型，规则只在测试里偶发对齐。
- 写路径（每事件）：`openSync` + `fstatSync` + `readSync` 尾字节 + `appendFileSync` + `closeSync`，
  然后 FTS 写入、把平均 1.6 KB 的 `ThreadMeta` 整份重新序列化写 SQLite、发布。`closingEvent()` 在每条
  事件前还要从文件尾部反向解析 JSON。
- 代码量：源码约 41k 行（daemon 18k、cli 8.6k、web 7.8k、protocol 2.9k、pi-extension 2.1k、connector 1.4k），
  测试 32.7k 行 / 268 文件 / 1,490 用例。静态扫描（排除测试引用）真正无引用的导出仅约 100 行。
  因此「减半」只能来自消除双实现与重复的传输、等待、DTO、夹具逻辑，不能来自删死代码；无功能损失的
  现实区间估计为 25–35%。
- 性能：真实 home 只有 60 Thread / 520 事件，当前规模下不存在有意义的 100×。性能目标必须写成指定
  工作负载下的局部目标（10 万事件长 Thread 的精确读取、10 万 Thread 列表、深分页、冷启动恢复），
  并注明同持久等级才比较。

## 3. 目标与非目标

**目标**

1. 每条业务规则只有一个实现，实时与重放共用。
2. 每次查询/读取的工作量由其访问范围决定，历史增长不拖慢新单。
3. 正常断线、普通重启、缓存或搜索投影落后不需要人干预；安全关键恢复先于接单。
4. 权威可证明：一个 Host 的 Order 事件与影响正确性的投影在一个事务里提交。
5. 保留全部现有功能、权限语义、精确历史与各入口行为；协议只断代一次。
6. 性能有可复现的验收矩阵，不以微基准替代端到端。

**非目标**

多租户、跨 Host 共识、远程 SQL 集群、物理分片、全量历史常驻内存、把 CLI/MCP/Web 文案统一。

**反目标**

- 长期双权威（JSONL 与 SQLite 同为可写权威）。
- 为迁移删除或旁路任何授权检查。
- 通过放宽权限、降级 TLS、或丢弃精确历史换吞吐。
- 用「删测试」达成代码减量；每删一条断言必须指明替代覆盖。

## 4. 备选路线与选择

| 路线 | 取舍 | 结论 |
| --- | --- | --- |
| **A. 内核先行，最后一次断代切换权威** | 先统一规则与模块边界，再把存储端口实现换成 SQLite；每一步可单独回退，换存储时调用面已收窄 | **采用** |
| B. 存储先行，再拆域 | 崩溃语义最早落地，但要在 9k 行巨石里改存储两次，断代风险集中，旧重放与新存储纠缠 | 不选 |
| C. 新内核并存、按开关切流量 | 长期双实现，授权与精确历史要验证两遍，与「减半」目标相反 | 不选 |

A 的代价：前两阶段没有用户可见性能收益，要先付等价性验证成本。这是可接受的，因为等价性测试本身就是
后续所有阶段的安全网。

## 5. 目标结构与依赖

先在 TypeScript 工作区内划分模块、约束依赖，不规定新建多少 npm 包。

| 模块 | 职责 | 允许依赖 |
| --- | --- | --- |
| `protocol` | zod wire 类型、方法表、浏览器可用类型；不引入 Node | 无 |
| `core` | 纯规则：Order 生命周期、目标状态、路由决策、Thread 投影、事件资格；显式时钟/身份/证据输入；产出新状态与声明式副作用 | `protocol` |
| `storage` | `EventLog` 端口；事件、关键投影、outbox；SQLite WAL 权威实现；JSONL 导入/导出器 | `protocol` |
| `transport` | Peer RPC、续连、复制、待发重试、背压、SSE 分帧 | `protocol` |
| `roster` | 名册/团队/频道、runtime 能力适配、进程编排 | `protocol`, `core`（只读决策） |
| `query` | 列表/快照/精确历史/搜索的投影与分页 | `protocol`, `core`, `storage` |
| `daemon` | 组合依赖、启动/关闭、把副作用交给 transport/roster | 全部 |
| 入口 | CLI / MCP / Web / Connector / pi-extension / Bridge；各自拥有文案、交互、退出码、等待预算 | `protocol`, 少量 `daemon` API |

依赖方向单向：入口 → daemon → {core, storage, transport, roster, query} → protocol。
任何模块不依赖整只 `Daemon` 对象。

## 6. 核心契约（本文最关键的接口）

### 6.1 Thread 投影：`evolve`

```ts
export interface EvolveContext {
  /** 事件写入时刻的地址解析；只影响展示字段，不影响状态判定。 */
  addressOf(agentId: string): string | undefined;
  /** 该 Host 的 journal 路径规则。 */
  threadFile(threadId: string, createdAt: number): string;
}

export function evolve(meta: ThreadMeta | undefined, env: ThreadEnvelope, ctx: EvolveContext): ThreadMeta | undefined;
```

- 语义与当前 `updateMeta` 逐字段等价（bounds、first-turn 标题、每轮重置、迟到的上一轮事件、报告、
  override、replaced、clarification 等）。
- 纯函数：不读 store、不读 registry、不改 trace、不发事件。
- 输入不足时返回 `undefined`（例如没有 `order.created` 就收到别的类型）。

### 6.2 目标状态机：`reduceTargets`

```ts
export interface TargetMachine {
  targets: Record<string, "pending" | "acked" | "done" | "failed">;
  replied: boolean;
  lastProgressAt?: number;
  candidates: string[];
  closed?: "done" | "failed" | "cancelled";
}
export type Effect =
  | { kind: "armAck"; agentId: string }
  | { kind: "armHeartbeat"; agentId: string }
  | { kind: "armDeadline" }
  | { kind: "clearTimer"; agentId: string }
  | { kind: "armGrace" }
  | { kind: "dispatch"; agentId: string }
  | { kind: "emit"; event: ThreadEventBody; skipTrack?: true }
  | { kind: "close"; status: "done" | "failed" | "cancelled" };

export function reduceTargets(state: TargetMachine, env: ThreadEnvelope, input: ReduceInput): { state: TargetMachine; effects: Effect[] };
```

- 实时路径把 `effects` 交给 daemon 执行（定时器、投递、写事件）。
- 重放路径**只**折叠 `state`，忽略 `emit`/`dispatch`/定时器类 effect，然后按当前持久证据重新协调。
- `ReduceInput` 显式携带 `collect`、`kind`、`mode`、`clarificationRecipient`、`now`，不读实例字段。

### 6.3 事件资格：已有纯函数保持

`prepareEventDisposition`、`event-preparation.ts`、`allowsEventAfterClose`、`missing*Evidence` 已经是纯的；
目标是把它们收进 `core/eligibility.ts`，由实时与重放共用。`recordEvent` 只保留「验证 → 资格 → 提交」。

## 7. 存储端口与权威切换

### 7.1 端口

```ts
export interface EventLog {
  append(env: ThreadEnvelope): { offset: number; bytes: number };
  readOrder(threadId: string, orderId: string): ThreadEnvelope[];
  readPage(threadId: string, cursor: PageCursor): { events: ThreadEnvelope[]; hasMore: boolean };
  readAfter(threadId: string, eventId: string, max: number): { events: ThreadEnvelope[]; found: boolean };
  readFromOffset(file: string, offset: number, maxBytes: number, maxEvents: number): ...;
  findLast(threadId: string, match: (env: ThreadEnvelope) => boolean): ThreadEnvelope | undefined;
  openThreadsPage(limit: number, after?: Key): ThreadMeta[];
  ...
}
```

两个实现：`JsonlEventLog`（现有行为，作为对照臂与导入源）与 `SqliteEventLog`（目标权威）。
端口之外不暴露 SQL、不暴露可任写的 DB 句柄。

### 7.2 权威切换门禁（独立阶段，人工确认）

1. 排空：停止接受新单，等在途 Order 关闭，旧写者全部退出。
2. 备份：SQLite 一致性备份 + JSONL 原始字节。
3. 导入：离线暂存区导入，逐事件核对 `eventId`、来源 Host、顺序、缺失/撕裂记录。
4. 核对：新旧读结果逐 Thread、逐 Order 比对；投影可重建且与导入一致。
5. 单权威标记：在一个事务里写入权威代际与迁移完成标记。
6. 再启动：整网按协议版本协同升级，旧代 daemon 明确拒绝并提示升级。
7. 切换后只支持向前修复；不承诺回退到旧快照或异步 JSONL。

普通启动**不**做迁移；迁移只走独立命令与演练。

### 7.3 同事务范围

事件、影响正确性的投影（assignment、recipient receipt/claim、outcome、最终报告索引）、outbox 在同一
事务提交。全文搜索、报表、JSONL 导出是独立追赶的可重建视图。附件实体、外部进程不在事务内。

## 8. 性能验收矩阵

固定 Node/SQLite、机器、文件系统、种子、并发与负载；标记冷/热、编排时间与 runtime 时间。

| 工作负载 | 规模 | 指标 |
| --- | --- | --- |
| 长 Thread 精确读 | 100 → 100,000 事件 | p50/p95/p99、返回字节 |
| Thread 列表/快照 | 1,000 → 100,000 Thread | p99、RSS、事件循环滞后 |
| 深分页 | 尾页 → 首部 | 每页成本 |
| 冷启动恢复 | 空/1 万/10 万 Thread | 监听 → 业务就绪 → 投影追平 |
| 混合读写 | 32/128 并发 Order | 持续吞吐（满足 p99）、每单磁盘/网络字节 |
| 高扇出 | 10,001 并列子项 | 单请求 CPU、RSS 峰值、写入放大 |
| 断线积压/慢消费者 | 有界队列 | 缺口可检测、内存上限 |

100× 只作为局部目标写在长 Thread 点查与索引化列表两行；端到端不报 100×。旧 JSONL 普通追加不显式
同步，与 SQLite NORMAL/FULL 不是同一持久承诺，跨承诺不相处。

## 9. 删代码与删测试政策

- 以「重复实现」为计量对象，不以文件移动为减量。
- 删除顺序：事件/恢复双实现 → SSE 分帧解析 → 精确结果 DTO → CLI/MCP 等待事实 → runtime 共用能力。
- 每删一条断言，记录替代覆盖（文件:用例名）。
- 测试分层：
  1. 纯规则表（core，快、穷举）；
  2. 入口契约（CLI/MCP/HTTP，解析/授权/呈现差异）；
  3. 失败注入（崩溃点、重启、断线、取消）；
  4. 真实 runtime / 安装包（少而慢）。
- 夹具先共享：CLI spawn、TLS enrollment、fake runtime 清理、最小 Thread 夹具。260 个测试文件的夹具
  减量是静态估计，节时数据另行测量。

## 10. 阶段与门禁

| 阶段 | 交付 | 过门条件 |
| --- | --- | --- |
| S0 方案 | 本文 + 独立审查 | 审查无阻塞项 |
| S1 Thread 投影收敛 | `core/evolve.ts`，`updateMeta` 委托 | 差分测试：真实 journal 重放 == 持久 meta；全量测试通过 |
| S2 目标状态机收敛 | `core/targets.ts`，`track` 改为执行 effect | 同一事件序列下状态与关闭时机等价；取消/扇出/澄清/重放测试通过 |
| S3 模块切分 | `core/ storage/ transport/ roster/ query/`，`Daemon` 只装配 | 依赖方向检查；无行为变化；全量测试与 typecheck |
| S4 存储端口 | `EventLog` + `JsonlEventLog` | 现有测试在端口上通过；基准脚本改用端口 |
| S5 SQLite 权威候选 | `SqliteEventLog`，单事务提交 | 真实 Order 切片 + 进程中断/断电边界；同持久等级性能对比 |
| S6 迁移与切换演练 | 导入器、核对器、演练脚本 | 隔离 home 全流程通过；无生产数据 |
| S7 旧路径退场 | 删除旧协议分支与旧重放 | 拒绝矩阵、真实宿主回归、发布门禁 |

本 session 交付 S0–S2（视进度到 S3 起步），其余按阶段提交。

## 11. 证据边界

本方案中的实测数字来自本机、热样本、合成或真实小规模数据；不是冷盘、p99、容量上限或生产尾延迟。
差分测试证明规则等价性，不证明断电耐久。SQLite 事务边界需要独立的进程中断与断电演练，SIGKILL 只证明
进程中断。

## 12. 与既有决策的关系

不推翻 ADR-0001（Root 在线中继）、ADR-0002（Registry 复制）、ADR-0004（离线直连）、ADR-0005/0006
（Bridge 与 mod）。ADR-0003（JSONL 事件权威）在本方案 S6 之后才被替代，S6 之前一切照旧。