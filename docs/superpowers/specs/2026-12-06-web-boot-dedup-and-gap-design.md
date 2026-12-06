# #319：Web 启动去重与重连缺口显式化

目标：去掉 Web store 每次启动的两轮全量刷新；让 WebSocket 重连的事件缺口可检测。只改 `packages/web/src/store.ts`；不改 daemon、协议、API 形状。保留：HTTP bootstrap（WS 不可用时仍有数据）、断线重连快照刷新、频道切换重置、草稿保留、Live 页回填、`lastEventId` 语义。

## 现状（已核对源码）

1. `start()`（`store.ts:552`）先 `void refresh()` 再 `connect()`；`initialize` 响应后（`store.ts:541`）又 `void refresh()`。健康启动打两轮 snapshot+channels+teams（6 个请求），第一轮的结果几乎立即被第二轮覆盖。
2. `backfillEvents()`（`store.ts:499`）读 `state.lastEventId` 发起 `GET /api/events/history?after=`；若 ring 里没有该 ID 返回 `gap:true`，函数直接 return——Feed 靠快照重同步，但 **Live 页（`state.events`）静默保留缺口**，没有任何标记。
3. 竞态：`refresh()` 内先 `applySnapshot` 再 `await backfillEvents()`；期间新 live 帧可推进 `lastEventId`，导致 backfill 用「未来」的游标取样，跳过快照与游标之间的事件（Live 页丢帧不可检测）。

## 方案

- **启动单轮**：`start()` 只 `connect()`；`initialize` 成功后的那次 `refresh()` 保留（它保证「订阅前发生的事件不丢」）。WS 连接失败/超时（比如 daemon 只开 HTTP、或 WS 被代理挡掉）时退回 HTTP：`connect()` 的 `close`/`error` 路径上若从未 `loaded`，触发一次 `refresh()`。`connected:false` 时 UI 已有断线提示，行为不变。
  - 保守边界：`initialize` 响应错误（unauthorized 等）路径保持现状（auth gate 自己处理）。
- **缺口显式**：`State` 增加 `eventsGap?: boolean`。`backfillEvents` 收到 `gap:true` 时 `set({ eventsGap: true })`；成功补齐或下一次全量快照重建 Live 时清除。Live 页在 `eventsGap` 时显示一行「事件流有缺口，重连后自动补齐/刷新」提示（zh/en，走现有 i18n dict）。
- **游标取样竞态**：`refresh()` 在发起快照请求**之前**记录 `const cursor = state.lastEventId`，快照落地后 `backfillEvents(cursor)` 用该固定游标，而不是落地后的最新值。期间到达的 live 帧照常应用；`appendEvents` 已按 eventId 去重，重放安全。
- 不改 `refresh()` 对 channels/teams 的并行请求、`snapshotSeq` 竞态保护和 `openThread` 重读。

## 备选与取舍

- 服务端 WS 推送全量快照替代 HTTP bootstrap：改协议和授权面，超出本片，不取。
- 给 Live 缺口做精确补齐（服务端按 ID 范围回放）：需要新端点与持久 ring，属 K2 传输片，本片只把缺口从「静默」变「可见」，不承诺补齐。

## 验收

新增/扩展 `tests/web-store-boot.test.ts`（mock fetch + mock WebSocket，模式沿用 `web-store-paging.test.ts`）：

1. 健康启动：`start()` 后 snapshot/channels/teams 各恰好 1 次请求（现状 2 次，先红）。
2. WS 永远连不上：仍完成一轮 HTTP bootstrap，`loaded:true`。
3. 重连且 ring 命中：事件按序补齐、无重复（eventId 去重）、`eventsGap` 不为 true。
4. ring miss：`eventsGap:true`；下一次成功快照后清除。
5. 快照在途期间来 live 帧：backfill 用快照前游标，事件不丢（构造 ring 返回序列断言）。
6. 现有 web 测试与全量回归通过；`npm run check --workspace @cafe/web && npm run build:web` 通过。

不改交互布局；Live 提示是状态行不是新组件，无需原型审批（沿用现有 banner 样式）。