# 接入 orca 之类的“反向” Agent（#73）

状态：**文档结论，不改代码。** 本文件回答一个反复被问到的问题：能不能把 orca（或其他已有
编排系统）写成 cafe 的 connector，让它接收 cafe 网络派发的任务并提交结果？

## 结论

**能做，但不能“写一个 connector”。** 现有的 connector SDK 是 **Customer-only**：它只能
*发* Order、跟 Thread，收不到 Order。

证据（当前代码）：

- `packages/cli/src/connector.ts` 的 `readManifest()` 硬性要求
  `kind === "customer-connector"`，其它 kind 直接报错。
- `@cafe/connector` 的客户端只有 `sendOrder` / `getThread` / `streamThread`
  （`packages/connector/src/client.ts`），没有 `agent/register`、没有 `order/deliver`、没有
  ack / reply。
- 要“收单”，必须走 **Barista 的 WebSocket 协议**（`agent/register` + `order/deliver` +
  `order/ack|heartbeat|reply|decline`，`packages/protocol/src/index.ts`）。

## 两条可行路线

- **A1（推荐，改动最小）**：orca 侧写一个独立的 cafe Barista 客户端，复用 `@cafe/protocol`
  的 `CafeClient`，对 cafe 就是一个普通 barista。这条路线**不需要改 cafe**。
- **A2（若要产品化）**：cafe 扩 connector SDK，新增 `defineBaristaConnector()` 或
  `kind: customer|barista`，并由 supervisor 像 pi/omp/codex/claude 一样管理生命周期。本质仍是
  A1 的协议，只是 cafe 提供宿主。

> 若要落地 A2，必须先有 owner 对“谁是任务图的主人”的决策（orca 已有一套任务图/合入/验收，
> cafe 的 team 也有一套）。#71 已定“合入归 developer agent，cafe 不做 workspace/branch”，
> 但任务图归属仍未决。

## 给实现者的提醒（避免重复踩坑）

- 读到“connector 收不到单”时，不要怀疑配置，这是 SDK 的契约：connector = Customer 侧适配器。
- orca 的控制面是 unix socket + MCP、部分动作 `humanOnly`；即使注册成 Barista，`group
  confirm`、预算这类动作在 orca 侧会被拒绝——这是 orca 的安全模型，不是 cafe 的问题。
- orca 是单机 unix socket；跨机 team 派活需要 orca 侧另起入口，或由 cafe 转发。

## 验收（若做 A1/A2）

- orca 侧一个进程注册为 barista（出现在 `cafe agents`），能收到 `order/deliver`、ack、reply，
  reply 出现在 Thread 里。
- 该 barista 能被 LLM 路由按 `tags/scope/description` 选中（不靠写死名字）。
- orca 的 `humanOnly` 拒绝在 cafe 侧能看到明确的失败原因（不是静默超时）。