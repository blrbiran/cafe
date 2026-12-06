# Cafe 架构演进总纲 v2（Round 80 设计）

日期：2026-12-06。状态：待独立评审，评审后进入实施计划。

本文是 [2026-12-04 架构路线图](../../specs/2026-12-04-cafe-architecture-roadmap.md) 的延续与重写。路线 A（内核先行、受控切换权威）、JSONL 作为当前事件权威、K0–K4 的实施依赖不变。本文回答一个更直接的问题：**在不牺牲现有功能的前提下，cafe 的整体架构应该如何收敛，才能让代码更少、测试更少但覆盖不降、请求工作量不随历史增长、长期无人值守可靠，并且后续扩展不再把复杂度堆回 `daemon.ts`。**

本文不是生产迁移手册。未实现的切片不改变当前启动、写入或授权行为。

## 1. 目标、边界与判定

### 1.1 用户目标（2026-12-06）

1. 整体最优、技术债最小、尽量不需要人干预。
2. 保留全部现有功能，删掉尽可能多的无用代码（“一半”是探索目标，不是配额）。
3. 删除无意义重复的测试；保留能证明产品承诺的测试。
4. 代码逻辑精炼、可维护；架构和算法是重点。
5. 性能显著提升（“100×”是局部热点目标，不是全系统承诺）：CPU、内存、传输、延迟。
6. 可量产、可部署到生产、稳定可靠；从后续扩展角度设计。

### 1.2 本轮明确不做

- 不切换事件权威，不改变 JSONL 可写路径。
- 不删除旧协议分支、旧 JSONL 写路径或 K1b 见证；它们只在 K4 过门后退役。
- 不引入多租户、跨 Host 共识、远程 SQL、物理分片、全量历史内存镜像。
- 不以放宽授权、降级 TLS、丢弃可恢复数据来换吞吐。
- 不按 LOC 配额删代码；没有替代证据的路径保持原样。

### 1.3 “整体最优”的可执行判定

一个改动只有同时满足以下条件才进入主线：

- **单一所有者**：每个事实（授权、投递、关闭、显示状态）只有一处可信实现；其他位置是投影或适配器。
- **有界工作**：一次请求的读行数、解析字节、队列长度、内存占用都有明确上限；历史增长不改变同一请求的成本阶。
- **确定性恢复**：重启、断线、确认丢失后，按持久证据续跑；不靠“再执行一次”猜测。
- **可观察退化**：投影落后、队列满、游标缺失时，返回明确状态或缺口，不静默丢数据。
- **行为保全**：每次减量都有替代实现和保留的失败证据；测试删除时记录替代覆盖。

## 2. 现状测绘（Round 80 静态与基线与）

### 2.1 规模

按 Git 跟踪的 `packages/*/src` 与 `tests` 统计（不含声明夹具生成物）：

| 范围 | 文件 | 行数 |
| --- | ---: | ---: |
| 产品 TS/TSX | 115 | 41,570 |
| 测试 | 276 | 34,856 |

产品分模块：daemon 18,540；cli 8,618；web 7,862；protocol 2,969；pi-extension 2,144；connector 1,507。

最大单文件：`packages/daemon/src/daemon.ts` **9,218 行**；`cli/main.ts` 3,167；`daemon/supervisor.ts` 2,123；`pi-extension/cafe.ts` 1,964；`daemon/store.ts` 1,758；`protocol/index.ts` 1,581；`daemon/server.ts` 1,540。

`daemon.ts` 中可识别的方法约 **354 个**；最大的是 `createOrderInner`（352 行）、`bindAgentMethods`（300）、`onChildDaemon`（186）、`updateMeta`（167）、`recover`（156）、`doctor`（138）、`dialRoot`（131）。

### 2.2 已确认的结构性问题

1. **历史相关的同步工作仍在主线程。**
   - `Store.appendEvent` 对每个 assignment 调用 `getOrderAssignment`，后者用 `readEvents(file)` 正读并解析**整个 Thread journal**。一个长 Thread 的每次派单/替换都付 O(文件) 成本。
   - `missingOwnerEvidence` / `missingAssignmentEvidence` 在入站校验中多次调用 `readOrderEvents` / `findLastEvent`；部分路径可复用一次读取，但当前没有请求级复用。
   - 这些是 roadmap 已定位的热点；本机基线为 100→10,000 事件时 assignment 命中 0.18→21 ms、缺失 0.38→32 ms（不同轮次夹具，局部基线）。

2. **`daemon.ts` 同时是组合根、领域服务、传输协调器和持久化协调器。**
   - 接单、派单、关闭、恢复、名册、Root 中继、TLS、Web API 辅助逻辑都在一个类里；方法之间通过 `this` 共享 128 个实例字段。
   - 结果不是“文件大”，而是**无法为一条规则建立窄接口**：任何抽取都容易把整只 Daemon 作为依赖带走。

3. **SSE 两条写流没有背压上限。**
   - `server.ts` 的 `stream()` 与 `eventStream()` 都忽略 `res.write()` 的返回值，没有 `drain`，没有每连接字节/条数上限；慢消费者会在 Node 内部缓冲区无限排队。
   - 两条流的生命周期代码重复（注册/清理/ping/结束），roadmap 估计可净减 15–20 行。

4. **测试夹具重复仍在，但已不是最大头。**
   - `tests/helpers.ts` 已提供 `startDaemon`、`waitFor`、`FAST`、`untilClosed`；仍有 33 处直接 `runDaemon(`、327 处 `mkdtempSync`、69 处 `execFile/spawn` 调用、4 个文件各自定义 CLI runner。
   - 删除测试必须以“同一承诺、同一故障、同一观察”为条件；只合并夹具，不删独立断言。

5. **无用导出的静态候选很多，但不能直接删。**
   - 808 个产品导出中，约 171 个在自身文件之外没有引用；其中一部分是有意的公共类型/包入口，一部分是纯内部类型。必须先分类（公共 API / 包内跨文件 / 文件内），再做去 `export` 或删除。
   - 粗略扫描未发现整文件死代码；`protocol/src/sse.ts` 通过包导出使用，`proc/guard.mjs` 是脚本入口，不是死代码。

## 3. 目标架构

### 3.1 模块与依赖规则

```
入口层        cli / web / mcp / connector / pi-extension / bridge
                 │  只依赖 protocol DTO 与 HTTP/WS/SSE 契约
接入层        server.ts（HTTP/WS/SSE）  peer/uplink（Host 间）
                 │  解析、认证、限流、把请求交给应用服务
应用层        order service / delivery service / roster service / query service
                 │  只依赖窄接口：Store、Clock、Router、Supervisor port、Transport port
领域规则      纯函数：状态转移、授权判定、关闭选择、摘要/投影
                 │  不读盘、不发包、不开进程
基础设施      Store（SQLite + JSONL） / TLS / discovery / proc / journal index
```

依赖方向只能向下。任何模块不得 import 整只 `Daemon`；`daemon.ts` 最终只保留组合根、启动/关闭、把端口接到实现上。

### 3.2 关键架构决定

1. **JSONL 仍是权威，但不再是每次查询的解析对象。**
   - 增加**派生的、可丢弃的、有界的 journal 索引**：按文件签名（dev/ino/size/mtime/ctime）失效，记录行偏移、orderId、assignmentId、replacement 引用。
   - 索引只加速“定位”，不改变“证据来自 journal 原文”。索引缺失、失效、文件过大时回退现有扫描。
   - 索引不持久化，不参与授权判断的最终证据；授权仍读原文。

2. **写入路径先固定事实，再做副作用。**
   - 创建/续单/替换/取消/关闭统一为命令：准备 → 提交前重验 → 提交（append + 事务性投影）→ 发布/投递。
   - 命令返回可观察结果；不把“WebSocket 发送成功”当作业务状态。
   - C/D 的持久预留、请求裁决、重启重驱是这条管线的门禁，不是另一套旁路。

3. **投递是持久义务，UI 实时流是可重取通知。**
   - Host 间投递：持久收件、确认、待发义务、断线重试；确认语义区分“传输写入”“应用持久接收”“runtime 领取/开始”。
   - UI SSE/WS：有界队列、缺口可见、重连重取；慢消费者被断开而不是拖垮进程。

4. **名册/运行时差异留在适配器。**
   - Supervisor 只计算 desired/observed 和启动/停止；Pi/OMP/Codex/Claude 的能力、取消、会话、写权限由适配器声明。
   - 不在 CLI、插件、daemon 各模拟一套宿主状态机。

5. **接入层共享协议原语，不共享授权路径。**
   - SSE 分帧、结果 DTO、错误结构、URL 组装、退避算法可以共享。
   - HTTP/Agent/Observer 的精确结果读、准入、直连/中继方向各自保留授权与故障边界。

### 3.3 扩展点

- **协议版本与能力协商**：新入口/新 runtime 通过 `features` 声明能力；旧 daemon 拒绝而不是猜测。
- **Store 端口**：应用层只依赖 `Store` 的窄方法；未来 SQLite 权威候选实现同一端口，不把 SQL 泄漏到应用层。
- **Runtime 适配器**：新增 Agent 运行时只实现 `RuntimeAdapter`（启动、取消、会话、能力），不修改 Supervisor 的协调规则。
- **Connector/入口适配器**：新增平台只实现 HTTP/SSE 客户端与呈现，不复制订单状态机。

## 4. 工作流与切片

按“先测工作量、再改结构、最后退役旧路径”的顺序。每片都必须独立可验证、可回退。

### W1 存储与查询：消除随历史增长的重复解析（本轮实施）

**W1.1 有界 journal 索引（S1）**

- 新增 `packages/daemon/src/journal-index.ts`。
- `Store.getOrderAssignment`、`Store.readOrderEvents`、`Store.appendEvent` 的 assignment 冲突检查改走索引；索引不可用时回退现有实现。
- 预算：单文件 ≤ 8 MiB 才缓存；总缓存按文件字节 ≤ 32 MiB；条目 ≤ 128；LRU 淘汰。
- 失效：`stat` 签名变化（含 inode）即重建；append 后增量更新；删除/替换/截断自动失效。
- 验收：
  - 10,000 事件 Thread 上，重复 assignment 查询不再解析全文件（计数器证明命中索引且读取字节有界）。
  - 追加冲突检测与旧实现等价：同 ID 同内容通过，同 ID 不同内容抛错。
  - 外部追加、文件替换、断尾、malformed 行、索引淘汰后结果与旧实现一致。
  - `readOrderEvents` 在 follow-up/replacement/取消夹具上与旧实现逐事件一致。
  - 内存上界可观测（`/api/health` 或 Store 指标）。

**W1.2 请求级读取复用**

- 在同一请求内复用一次 `readOrderEvents` 结果（如 `orderResult` + 授权校验），不跨请求缓存。
- 只在测量证明重复读取存在时接入；不引入行为变化。

**W1.3 列表/聚合增量**

- 团队、频道列表一次请求最多执行一次同范围 outcome 聚合（roadmap 已提出）。
- 高扇出父项用索引存在性/增量计数，不物化全部子项；先量读行/字节再改。

### W2 传输与背压：慢消费者不能拖垮进程（本轮实施 S2）

- 新增 `packages/daemon/src/sse-writer.ts`：共享的有界写队列。
  - 尊重 `res.write()` 返回值；`false` 后停止写入，等 `drain`。
  - 队列上限：按字节和帧数双限（默认值可配置，测试可注入）。
  - 溢出：写 `event: gap`（reason `slow_consumer`）并结束该连接；UI 重连后按快照/游标重取，CLI/Connector 按各自重试策略处理。
  - ping 也走同一队列，不绕过背压。
- 两条 SSE 流改用该 writer；删除重复的生命周期代码。
- 验收：真实回环慢读者测试中，写队列有界；溢出时连接结束且带 gap；正常客户端不丢事件；现有 SSE/CLI/Web 测试全过。

### W3 内核边界：把规则从 `daemon.ts` 移出（后续切片）

- W3.1 先抽**纯函数**：关闭选择、assignment 证据匹配、摘要/投影、授权判定。
- W3.2 再抽**应用服务**：order intake、delivery、roster、query，各自依赖窄接口。
- W3.3 `daemon.ts` 只保留组合根与生命周期。
- 验收：每次抽取前后，同一组真实入口测试（HTTP、WS、跨 Host、重启、取消、权限）通过；不改变持久格式和协议。

### W4 命令与恢复：C/D 过门后接真实写入（沿用 roadmap）

- C：assignment 绑定、持久预留、收件确认、重启重驱、ACK 丢失。
- D：不可创建的请求裁决、原响应/原 ID、指纹冲突、过期/降级。
- 过门后接创建/续单 → 替换 → 取消/关闭/级联。

### W5 运行时与名册：单次协调、适配器声明能力

- 一次同步只计算一次 desired 集合；逐成员失败隔离；TUI 占用/主动停止/重连窗口继续有效。
- 用空闲唤醒、进程数、峰值 RSS、恢复时间决定是否合并定时工作。

### W6 入口与测试：减量而不降覆盖

- 共享夹具：CLI runner、TLS enrollment、fake runtime 清理、最小 Thread、daemon 生命周期。
- 规则层跑完整状态组合；入口测试只验证解析、授权、传输、呈现差异。
- 删除测试时记录：删除了哪条断言、哪条替代测试仍能抓住原缺陷。
- 保留：TLS 信任隔离、真实 runtime/安装包、跨 Host、崩溃点、取消、exact ID、快照权限、非空运行证明。

## 5. 代码与测试减量账本

减量不是目标本身；以下每一项都必须有替代实现、测试证据和退场条件。

### 5.1 产品代码

| 候选 | 位置 | 预估净减 | 门禁 |
| --- | --- | ---: | --- |
| SSE 生命周期重复 | `server.ts` 两条流 | 0（本轮共享 writer，生命周期去重未完成） | S2 共享 writer + 慢读者测试 |
| 原子写临时文件 + 宽容 JSON 读 | cli/connector、cli/extension、connector/state、config、supervisor | 11–16 | 共享 helper + 各入口测试 |
| Agent 运行时排队 ACK/heartbeat/移除 | serve、bridge/barista、session-host、pi-extension | 20–30 | 各 runtime 契约测试；不合并授权差异 |
| CLI/MCP 凭据文件创建与校验 | `cli/main.ts` | 17–22 | CLI/MCP 真实入口测试 |
| 本地附件上传 | cli/artifacts、mcp、pi-extension | 10–15 | 真实上传/下载测试 |
| 关闭后等待委派报告 | cli/follow、mcp | 12–16 | 等待/取消语义测试 |
| 结果 DTO 渲染 | daemon、CLI、MCP、CafeClient、pi | 10–14 | 结果字段对账 |
| HTTP 错误解析 | connector/client、web/api、cli/errors | 8–12 | 各入口错误形状测试 |
| URL 组装/端点分类 | daemon、web/api、protocol/urls | 6–9 | 真实请求测试 |
| Registry 记录变换 | daemon snapshot/增量 | 4–8 | 快照/增量对账 |
| JSONL 容错解码 | store.ts | 4–7 | 与 S1 索引共用解码器 |
| 指数退避算术 | client、web store、connector、supervisor | 3–6 | 不合并终止语义 |

**明确不合并**：HTTP/Agent/Observer 的精确结果读（授权不同）；精确 decline/meta decline/observer 预览（证据范围不同）；HTTP 准入与 WS 初始化；直连/子→Root/Root→子中继（准入方向不同）；Root 快照/子 registry sync/版本增量/Web 增量；精确 Order 状态与整 Thread 任务状态；CLI/MCP/Pi 的等待终止策略；heartbeat 租约/传输 keepalive/SSE ping。

**旧路径退役**（只在 K4 或对应替代测试过门后）：K1b JSONL 见证/路径锚点/兼容恢复；`Store` 整文件读/反向扫描/tail；CLI 直接 import `daemon/src/tls/*`；`noLock` 与测试专用 `commitPendingEvents`；旧协议分支。

### 5.2 测试

| 类别 | 现状 | 动作 |
| --- | --- | --- |
| CLI runner | 4 个文件各自定义 | 共享 `tests/cli-runner.ts`，保留各入口断言 |
| daemon 启动 | 33 处直接 `runDaemon(`，5 个文件重复停止/重启配方 | 共享 `startDaemon`/`restartDaemon`；保留需要自定义 Home 的 TLS/重启测试 |
| `waitFor` | 3 套实现（helpers 已是共享版） | 统一到 helpers；删除本地副本 |
| TLS enrollment | 1 个共享 helper 文件，内部仍有重复读取器 | 收拢 SPKI/leaf/raw HTTP collector；保留 fail-closed 断言 |
| `mkdtempSync` | 327 处 | 不追求全替换；只在重复配方中共享生命周期 helper |
| 合成负载 | store UTF-8 矩阵 57,600 行、assignment inbox 4,999 行 | 改成确定性跨块小夹具，保留字节边界与原文断言 |
| 断言重复 | 分配回执/重启 4 个边界；手动续证 2 处 | 合并手动续证；回执边界各留一条 |
| 旧存储测试 | K1b 格式、JSONL 读写、普通启动修旧数据 | K4 后退役；格式输入移到离线导入测试 |

规则：只有“输入和前置事实相同、要守的承诺相同、失败观察相同”才共享断言。源码正则测试先用行为测试确认它守的是什么，再决定替换或删除。

## 6. 性能计划

### 6.1 负载矩阵（报告，不是支持上限）

- 单机 / 三 Host。
- 空闲、1、32、128 并发 Order。
- 热 Thread 100 → 100,000 事件；库 1,000 → 100,000 Thread。
- 短回复、长结果、显式扇出、断线积压、慢浏览器、历史超过分配内存的冷读。
- 固定 Node/SQLite、机器/文件系统、种子、并发；标缓存热/冷、编排时间与外部 runtime 时间。

### 6.2 四段计时

入口→提交、提交→收件、收件→领取/进入 runtime、结果→订阅端可见；模型时间单列。不可丢的 Host 投递与可重取的 UI 流分别定预算。

### 6.3 指标

p50/p95/p99、满足 p99 的持续吞吐、CPU/单、峰值 RSS、event-loop 延迟、WAL 峰值、每单磁盘/网络字节、失败与积压年龄。至少五轮热测试；样本不足时不报生产 p99。

### 6.4 100× 的适用范围

- **可以追**：本可 O(1) 或 O(页) 完成、却按历史线性扫描的工作（assignment 点查、当前 Order 读取、列表聚合、启动枚举）。
- **不能拿微基准替代端到端**：整单提交、模型调用、跨 Host 往返。
- **不承诺**：全系统 100×；同一持久等级之外的比较；冷盘/首次读的线性成本。
- 每个“100×”必须绑定固定负载、对照臂、读行/字节计数和 CI 门禁。

### 6.5 本轮性能验收

- S1：10,000 事件 Thread 上，重复 assignment 查询的解析字节从 O(文件) 降到 O(1) 行；计数器可证。
- S1：assignment 追加冲突检查不再随 Thread 历史增长。
- S2：慢读者队列有界；溢出被观察且可重取。
- 不声称产品 p99 或全系统提速。

## 7. 本轮实施范围（Round 80）

按顺序实施，每片独立提交、独立验证：

1. **S1 有界 journal 索引**（W1.1）。
2. **S2 SSE 共享有界 writer**（W2）。
3. **S3 测试 CLI runner 共享**（W6 的第一项，低风险）。
4. **S4 无用导出分类与安全去 `export`**（只做静态可证、tsc 通过的部分；不做大范围删除）。
5. **S5 抽离 assignment/authority 证据的纯函数**（W3.1 的第一刀），行为不变。
6. **评审修复**：S2 的重放背压（逐帧 drain）、命名帧消费、S1 的 fail-closed 读回与计数。

每片完成后：`npm run typecheck`、相关测试、最后全量 `npm test`；提交一笔 commit。

## 8. 风险与回退

- **S1 索引正确性**：索引只是派生缓存；任何签名不匹配、读到的行与期望不符、文件过大或异常，都回退现有扫描。索引不持久化，删除即可回退。
- **S2 背压行为**：慢消费者会被断开；这是 UI 流既有“可重取”语义的显式化。CLI/Connector 的重连与游标行为保持；溢出事件可观察。
- **S3 夹具替换**：只改调用方式，不改断言；逐文件替换并跑该文件测试。
- **S4 去导出**：只对包内非公共类型执行；tsc 全量通过；公共入口（`packages/protocol/src/index.ts`、各 package `exports`）不动。
- **不改变**：持久格式、协议、授权、关闭选择、JSONL 权威、TLS 信任。

## 9. 独立评审记录

评审者：独立子代理（ecc:architect），2026-12-06。评审结论：方向正确；S1 是真实热点，S2 是真实风险，但初版 S2 会误伤健康客户端，S1 尚未满足“有疑即回退”。

处理结果：

- **C1 大重放被误判为慢消费者。** 重放改为逐帧 `await writer.drain()`，帧直接写给 socket，不经有界 live 队列；只有订阅后的实时帧进入队列。新增“200 帧健康重放 + 短暂背压”测试。
- **C2 CLI/Connector 不认识 `gap` 帧。** 新增 `sseEnvelopes`（命名帧跳过），`follow`、MCP、`cafe tail`、Connector 统一使用；新增命名帧跳过测试。
- **C3 索引不够 fail-closed。** 构建时校验 envelope 形状并逐行捕获；读回时验证 offset 是行首、行可解析、行内容仍匹配请求的 assignment/order；任何不匹配退回原扫描。新增标量行、歧义、无 LF 尾、重复 creation、读行/字节计数测试。
- **I1** 计划中的 creation 规则更正为“最新/最后 creation”，并补重复 creation 等价测试。
- **I2** 增加 `maxLinesPerFile`，防止换行密集文件用偏移数组撑爆预算。
- **I3** 增加 `readLines`/`readBytes` 计数，并断言暖查询只读索引行。
- **I4** 补字节预算淘汰、`noteAppend` 失配、200 事件等价、歧义、无 LF 追加、健康重放测试。
- **I5** `eventStream` 在重放前注册 close；重放溢出后返回，不再注册 listener/ping。
- **I6** append 用已打开 fd 的 `fstat` 生成前置签名，避免额外 `stat`；未命中索引不建索引。
- **I7** 本轮**未完成** SSE 生命周期去重；共享 writer 已落地，cleanup/ping 仍重复，净减为负，记录在案。S2 的收益是本轮新增的背压安全，不是行数减少。
