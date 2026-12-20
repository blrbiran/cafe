# cafe：Thread 行拆分（不可变 head + 可变 state）—— 设计与离线测量

> #319，Round 100。本轮只做设计与离线测量，不改 `packages/` 下的产品代码。目标是减少每次 COMMIT 写的页数。判定线：每次 COMMIT 至少少写 8% 的页，且读路径不退化，才值得做。
>
> **结论：不做（no-go）。** 拆分让每次 COMMIT 多写 2.9%（相对布局对照组多 1.8%），列表读取约慢一倍。测了六个替代方案，最好的一个只少写 1.2%（相对对照组），离 8% 很远。见 §6、§7。

## 1. 现状与测量方法

**Schema 3**（`packages/daemon/src/store.ts` 的 `schemaV1..V3`，查询在 `store/threads.ts`）：

- 一张 rowid 表 `threads(thread_id TEXT PRIMARY KEY, created_at, status, channel, parent_order_id, meta, last_activity, parent_thread_id, content_activity, terminal VIRTUAL)`。
- 主键会带出自动索引 `sqlite_autoindex_threads_1`。
- 另有 10 个二级索引：
  - `threads_created_id`
  - `threads_channel_created_id`
  - `threads_channel_activity`
  - `threads_channel_content_activity`
  - `threads_open_created`（partial，`terminal = 0`）
  - `threads_closed_activity`（partial，`terminal = 1`）
  - `threads_failed_created`、`threads_cancelled_created`（partial）
  - `threads_children`、`threads_children_order`（partial，只有子 Thread 才写）
- `ThreadRows.write` 先读旧行。UPDATE 只 SET 值变了的索引列（Round 92 起），但每次都整段重写 `meta` JSON。

**录制**：

- 命令：`node scripts/perf-p99.ts --pages-save=<dir>`。全量形状：480 个 Order，1 个 Root + 2 个子 Host，Root 上有 10,000 条历史 Thread。
- 3 条 trace，共 61,074 个写操作、3,230 次 COMMIT。
- 基线 **19.67 页/COMMIT**，回放 0 错误。Round 99 那份录制是 19.13；两次运行形状相同，数值不同。只在同一份录制内部比较。

**工具**：

- `scripts/pages-scenarios.ts`（本轮新增，`perf-p99.ts` 头注释早就引用过这个文件名）。
- 每个方案先在快照副本上跑 `setup` 迁移；这一步不计时，也不计页。
- 然后回放录下的写操作，把 `threads` 相关语句改写成该方案的语句，交给 `sql-pages.ts` 的 `compare` 计算 WAL 帧数。
- 回放是确定的：同一份录制重跑，帧数完全相同（已验证）。

```
node scripts/perf-p99.ts --pages-save=$DIR          # 录制（约 1 分钟）
node scripts/pages-scenarios.ts $DIR                # 所有方案的页数
node scripts/pages-scenarios.ts $DIR --plans        # 每条 Thread 读查询：schema 3 与拆分的查询计划
```

**基线里 Thread 写入占多少**（`analyze`，留一法）：

| 写入 | 帧数 | 占比 |
|---|---:|---:|
| `INSERT INTO events` | 27,587 | 43.4% |
| `INSERT INTO threads` | 16,562 | 26.1% |
| `UPDATE threads SET meta, status, …` | 7,480 | 11.8% |
| `thread_participants` | 4,768 | 7.5% |
| `search_index` | 4,162 | 6.6% |

去掉 INSERT 后，后续 UPDATE 都匹配不到行，所以 INSERT 那一行的 16,562 帧已经包含整个 Thread 生命周期的代价：**每个 Thread 约 14.8 页**。

| `threads` 索引 | 帧数 | 占比 |
|---|---:|---:|
| `threads_channel_activity` | 1,846 | 2.9% |
| `threads_channel_content_activity` | 1,846 | 2.9% |
| `threads_open_created` | 1,667 | 2.6% |
| `threads_channel_created_id` | 1,388 | 2.2% |
| `threads_created_id` | 1,373 | 2.2% |
| `threads_closed_activity` | 1,225 | 1.9% |
| `threads_failed_created` | 90 | 0.1% |

**8% 的门槛有多高**：要从 63,538 帧里减掉 5,083 帧，也就是每个 Thread 少写约 4.5 页，相当于 Thread 写入代价的三分之一。

**每次更新改了 meta 的哪些字段**（Root 的 trace，578 次 UPDATE）：

- 每次都变：`lastActivityAt`、`contentActivityAt`。
- 545 次：`status`。
- 520 次：`targetStates`。
- 470–480 次：`replies`、`closedAt`、`finalReplyAt`、`firstReplyAt`、`finalReplyChildren`。

meta 在创建时约 0.9 KB，关闭时约 2.6 KB，增长几乎全来自 `replies`（每条最终 meta 的 `replies` 平均约 680 字符，大部分是中文）。**状态迁移和 meta 重写发生在同一时刻**：变成 done 的那次写，同时带来了 replies。

## 2. 拆分设计（schema 4 候选）

### 2.1 表

```sql
-- 创建时写一次；之后只有 head 字段真的变了才改（写路径会比较）。
CREATE TABLE thread_heads (
  thread_id        TEXT PRIMARY KEY,
  created_at       INTEGER NOT NULL,
  parent_thread_id TEXT,
  parent_order_id  TEXT,
  head             TEXT NOT NULL      -- meta 中的 HEAD_KEYS 部分（JSON）
) WITHOUT ROWID;

-- 状态迁移改这一行。
CREATE TABLE thread_states (
  thread_id        TEXT PRIMARY KEY,
  created_at       INTEGER NOT NULL,  -- 不可变列的副本，给 open/failed/cancelled/channel 索引用
  channel          TEXT NOT NULL,     -- 只存在这里（会变的频道搬移也只改这一行）
  status           TEXT NOT NULL,
  last_activity    INTEGER NOT NULL,
  content_activity INTEGER NOT NULL,
  state            TEXT NOT NULL,     -- meta 去掉 HEAD_KEYS 后的部分（JSON）
  terminal INTEGER GENERATED ALWAYS AS (CASE WHEN status IN ('done','failed','cancelled') THEN 1 ELSE 0 END) VIRTUAL
) WITHOUT ROWID;
```

`HEAD_KEYS = threadId, kind, from, orderHost, origin, createdAt, file, parentThreadId, parentOrderId`。

这是布局选择，不是正确性前提。写路径会拿新 head 与已读出的旧 head 比较，不同就 `UPDATE thread_heads`。所以将来某个字段在后续 turn 里变了，结果仍然正确，只是多写几页。读取时，meta 在 JS 里合并：`{ ...JSON.parse(head), ...JSON.parse(state) }`。

**为什么用 WITHOUT ROWID**：rowid 表加 TEXT 主键，就是两棵 b-tree（表加自动索引）。拆成两张这样的表，插入时要写 4 棵；用 WITHOUT ROWID 只写 2 棵，与现状持平。rowid 版也测了，见 §6 的 `split-rowid`。

### 2.2 索引归属

| 索引 | 归属 | 理由 |
|---|---|---|
| `(created_at DESC, thread_id DESC)` | heads | 不可变列 |
| `children`、`children_order`（partial） | heads | 不可变列 |
| `channel_created_id` | states | `channel` 只放在 states |
| `channel_activity`、`channel_content_activity` | states | 列会变 |
| `open_created`（`terminal = 0`）、`closed_activity`（`terminal = 1`） | states | 随状态迁移进出 |
| `failed_created`、`cancelled_created`（partial） | states | 随状态迁移进出 |

完整 DDL 见 `scripts/pages-scenarios.ts` 的 `splitSql()`。

### 2.3 写路径

- **INSERT**：写一行 heads，再写一行 states。
- **UPDATE**：`thread_states` 只 SET `state` 和值变了的列（规则同 Round 92）。`thread_heads` 只在 head 或 parent 列变了时才写。
- **DELETE**：两张表都删。
- `channel_stats`、`thread_participants` 不变。

## 3. 迁移：schemaV4 梯级

在 `initialize()` 里加 `if (version < 4) this.schemaV4();`，并把 `SCHEMA_VERSION` 提到 4。按 Round 98 的规则：只新增梯级，不改已有梯级；与版本号写入在同一个 `BEGIN IMMEDIATE` 里完成。

```ts
/**
 * Schema version 4: `threads` splits into an immutable head and a mutable state row.
 * (Not adopted — see the 2026-12-09 thread-row-split spec; kept here as the reviewed shape.)
 */
private schemaV4(): void {
  const HEAD = "'threadId','kind','from','orderHost','origin','createdAt','file','parentThreadId','parentOrderId'";
  this.db.exec(`
    CREATE TABLE IF NOT EXISTS thread_heads (...) WITHOUT ROWID;   -- §2.1
    CREATE TABLE IF NOT EXISTS thread_states (...) WITHOUT ROWID;  -- §2.1
    INSERT INTO thread_heads(thread_id, created_at, parent_thread_id, parent_order_id, head)
      SELECT thread_id, created_at, parent_thread_id, parent_order_id,
             (SELECT json_group_object(key, json(meta -> fullkey)) FROM json_each(meta) WHERE key IN (${HEAD}))
        FROM threads ORDER BY thread_id;
    INSERT INTO thread_states(thread_id, created_at, channel, status, last_activity, content_activity, state)
      SELECT thread_id, created_at, COALESCE(channel, 'default'), status,
             COALESCE(last_activity, created_at), COALESCE(content_activity, last_activity, created_at),
             json_remove(meta, '$.threadId','$.kind','$.from','$.orderHost','$.origin','$.createdAt','$.file','$.parentThreadId','$.parentOrderId')
        FROM threads ORDER BY thread_id;
    DROP TABLE threads;   -- 连带删除它的 11 个索引
    CREATE INDEX thread_heads_created_id ON thread_heads(created_at DESC, thread_id DESC);
    -- ……其余 9 个索引见 §2.2 / splitSql()
  `);
}
```

迁移需要配套的改动：

- `schemaV1` 里那些针对 `threads` 的探测（`ALTER TABLE threads ADD COLUMN …`、建索引）只在 `version < 1` 时运行。所以 v4 之后它们不会再碰已删除的表，但 v0 → v4 的家目录会依次跑 v1、v2、v3、v4。
- `ThreadRows` 的读写全部改到两张表上。
- `store.ts` 的 `threadFile`、journal 导入、孤儿参与者清理、`deleteThreads` 要改。
- `replication.ts` 的 `recentThreads` 要改。
- `search.ts` 的 backfill 与按频道过滤要改。

另一种做法：建一个兼容视图 `CREATE VIEW threads AS SELECT …, json_patch(h.head, s.state) AS meta FROM thread_heads h JOIN thread_states s USING(thread_id)`，读 SQL 可以少改。但 `json_patch` 会删掉值为 `null` 的键，这个语义与现在不同，所以设计里不用视图。

## 4. 读路径计划

`--plans` 在快照 0（10,000 条历史 + 录制开始时的活 Thread）上，先 `ANALYZE`，再分别对 schema 3 和拆分跑 `EXPLAIN QUERY PLAN`。耗时取 15 次的中位数。机器负载约 65，**耗时只作参考，只看倍数**。

**所有查询在拆分后仍走索引**：没有新出现的全表 SCAN，也没有新的 temp B-tree。代价是每读一行多一次另一张表的主键查找。

| 读路径（调用方） | schema 3 | 拆分 | 参考耗时 |
|---|---|---|---|
| `get` / `isCurrentOrder` / `currentOrderIds` / 写前读旧行 | autoindex 查找 | states（加 heads）主键查找 | 2 → 10–26 µs |
| `list(200)` / 游标（`/api/threads`、`/api/snapshot`） | `threads_created_id` | `heads_created_id`，再按主键查 states | 1.4 → 3.5 ms |
| `list status=done` | `threads_created_id`（加过滤） | 同上（加过滤） | 1.9 → 3.7 ms |
| `list status=failed` / `statusPage(failed)` | `threads_failed_created` | `states_failed_created`，再按主键查 heads | 1.5 → 3.9 ms |
| `list status=working`（open） | `threads_open_created` | `states_open_created`，再按主键查 heads | 6 → 10 µs |
| `listIn(channel)`（`/api/threads?channel`、快照） | `threads_channel_created_id` | `states_channel_created_id`，再按主键查 heads | 1.6 → 3.7 ms |
| `listIn(channel, failed)` | `threads_channel_created_id`（加过滤） | 同形 | 2.7 → 21 ms |
| `listByParticipant` | 参与者子查询，加主键查找，加 temp B-tree（现状就有） | 同形，多一次 heads 主键查找 | 54 → 155 ms |
| `listByParent` / 游标 / `threadCreatedAt` / `listByParentOrder` / `childrenForParents` | `threads_children(_order)` | `heads_children(_order)`，再按主键查 states | ≈ 持平 |
| `listInByActivity`（`last_activity` / `content_activity`）/ `listInByContentAfter` | `threads_channel_(content_)activity` | `states_channel_(content_)activity`，再按主键查 heads | 1.6 → 4.0 ms |
| `hasOpenIn` / `channelHasAny` / `refreshChannelTimes` | `threads_channel_activity` | `states_channel_content_activity` | 2.9 → 21 ms（hasOpenIn） |
| `openPage` / 游标 / `listOpen` | `threads_open_created` / `threads_created_id` 扫描 | `states_open_created` | 5 → 8 µs；`listOpen` 13 ms → 8 µs |
| `terminalPage` / `reportedWithoutFinalReportPage` / `page` | `threads_created_id` | `heads_created_id`，再按主键查 states | 12 → 23 ms；32 → 171 ms；4.9 → 8.6 ms |
| `stale` / `all` / `count` | `threads_created_id` / autoindex | `heads_created_id` | `all` 119 → 166 ms |
| `unansweredClarifications` / `channelStatsFromTable` / `channelOutcomesFromTable` | SCAN（现状就是） | SCAN states | 27 → 20 ms；11 → 89 ms |
| `threadFile` / journal 导入扫描 / 孤儿参与者 | autoindex / SCAN | heads 主键 / SCAN heads | 持平或更快 |
| replication `recentThreads`（open / closed） | `threads_open_created` / `threads_closed_activity` | `states_*` 同名索引 | 5 µs 持平；0.1 → 3.9 ms |
| search backfill / 按频道 join | `threads_created_id` / autoindex | heads / states 主键 | 1.4 → 3.0 ms；持平 |

**读路径结论**：

- 计划形状全部保留。`listOpen` 因为改用 `terminal = 0` 反而变快；这一点不拆分也能做，是一个独立的小修复。
- 每行都要多一次另一张表的 b-tree 查找，而且 states 行带着最大的 JSON。所以 Web 与 API 的列表路径（`list(200)`、`listIn`、`listInByActivity`）参考耗时约 ×2.3。
- 不管负载噪声多大，方向一致，**算读退化**。

## 5. 替代方案

1. **narrow**：不拆表。`status`、`lastActivityAt`、`contentActivityAt` 只存在列里，从 meta JSON 中删掉，读取时由列覆盖回去。只有其他字段变了，才重写 meta（`UPDATE … WHERE meta IS NOT ?`）。
2. **replies**：不拆表。`replies` 移出 meta，放进 `thread_replies(thread_id, n, reply, PRIMARY KEY(thread_id, n))`。新回复是 INSERT，未变的回复不写，meta 不再从 0.9 KB 长到 2.6 KB。
3. **wor**：仍是一张 `threads`，改为 WITHOUT ROWID，省掉自动索引那棵 b-tree。
4. **组合**：narrow+replies、split+replies；另测 split-rowid（拆分，但用 rowid 表）。
5. **control**：用迁移同样的复制方式重建 schema 3 的 `threads`。它用来对照「表被重写后页面更紧凑或更松」这一布局效应：所有迁移都会重写表，只和基线比会把布局效应算进方案里。

## 6. 测量结果（同一份 480-Order 录制，3,230 次 COMMIT）

| 方案 | 帧数 | 页/COMMIT | 相对基线 | 相对对照组 |
|---|---:|---:|---:|---:|
| 基线（schema 3，录制原样） | 63,538 | **19.67** | — | −1.0% |
| control（schema 3 重建） | 64,189 | 19.87 | +1.0% | — |
| **split**（heads + states，WITHOUT ROWID） | 65,365 | **20.24** | **+2.9%** | **+1.8%** |
| split-rowid | 66,366 | 20.55 | +4.5% | +3.4% |
| split+replies | 66,389 | 20.55 | +4.5% | +3.4% |
| wor（threads WITHOUT ROWID） | 63,618 | 19.70 | +0.1% | −0.9% |
| narrow | 64,232 | 19.89 | +1.1% | +0.1% |
| replies | 63,400 | 19.63 | −0.2% | −1.2% |
| narrow+replies | 63,923 | 19.79 | +0.6% | −0.4% |
| *门槛（−8%）* | *≤ 58,455* | *≤ 18.10* | | |

所有回放都是 0 错误。重跑结果逐帧相同。

**为什么拆分不省页**：

- **页数由 b-tree 的数量决定，不由行宽决定。**
  - 一个 Thread 插入时写 7 棵 b-tree：表、主键、`created_id`、`channel_created_id`、两棵 activity 索引、`open_created`。
  - 关闭时写 5–6 棵：表叶子、`open_created` 删除、`closed_activity` 插入、两棵 activity 索引各删一条再插一条，失败时还有 `failed_created`。
  - 每次 COMMIT 通常只带一个事件，不同 Thread 之间很少共享页，所以每棵 b-tree 至少一页。
  - 拆分只是把这些 b-tree 分到两张表上，一棵都没少。Round 92 起 UPDATE 本来就不碰不可变列的索引，拆分在这里没有可省的。
- **WITHOUT ROWID 的大行会溢出。**
  - 4 KiB 页上，WITHOUT ROWID（索引式 b-tree）每个 cell 本地最多放约 1,002 B，rowid 表叶子可放约 4,061 B。
  - 关闭后的 state JSON 约 2.2 KB，会进溢出页，每次重写要写叶子加溢出页。
  - `wor` 同理：它省掉了自动索引，省下的页又被溢出吃掉，净值 ≈ 0。
- **split-rowid** 每次插入写 4 棵主 b-tree（两张表各有表和自动索引），最差。
- **narrow 几乎为零**：这份负载里，标量列变化与 meta 其他字段的变化（replies、targetStates、closedAt）在同一次写里发生。只改标量的 UPDATE 只有 79 次（总共 1,367 次）。
- **replies 只有 −1.2%**：
  - meta 不再变大，`threads` 叶子少了分裂。
  - 但每条回复都多一次 `thread_replies` 的插入（rowid 表加主键索引，两棵 b-tree）。两头几乎抵消。

## 7. 风险（如果仍要做）

1. **写页数变多**（实测 +1.8% 到 +2.9%），与目标相反。
2. **读退化**：
   - 每行读取多一次 b-tree 查找，列表约 ×2 到 ×2.5（参考值）。
   - `/api/snapshot`、`/api/threads` 正是 p99 里在看的指标。
3. **溢出**：任何 WITHOUT ROWID 表上超过约 1 KB 的行都会溢出。
   - 如果 state 改成 rowid 表，就又多一棵自动索引，或者要引入整数代理键。
   - 无论哪种，b-tree 数都比现在多。
4. **一致性**：
   - `created_at` 存两份。它不可变，所以只是迁移时的一次复制。
   - head/state 的合并，依赖写路径的比较；如果哪天漏了比较，读到的就是旧的 head。
   - 不能用 `json_patch` 视图，原因见 §3 的 null 语义。
5. **迁移**：
   - 启动时在一个事务里重写整张 `threads` 并重建 10 个索引，大家目录会在启动时停顿。
   - 降级只能靠 schema 版本闸门拒绝，旧版 cafe 打不开 v4 的家目录。
6. **录制的代表性**：
   - 录制里都是单 turn 的 Order。多 turn 的 Thread 会有更多状态迁移，但每次迁移在两种布局下写的索引项相同，所以结论的方向不变。
   - 历史 Thread 的 ID 是合成的（`H…`），新 Thread 是 ULID。两者插入位置的聚集方式与生产家目录不完全一样，所有方案受到的影响相同。

## 8. 建议

**不做（no-go）。** 门槛是 ≥ 8% 少写且读不退化。拆分实际是 **+2.9%**（相对对照组 +1.8%），读路径约慢 ×2。测过的替代方案里最好的是 `replies`，也只有 −0.2%（相对对照组 −1.2%）。没有一个方案接近门槛。

Thread 写入真正的杠杆是**每个 Thread 生命周期碰的 b-tree 数量**，而不是行怎么切。

- 每个 `threads` 二级索引的代价都在 1.9–2.9% 之间（§1）。
- 要跨过 8%，大约要去掉三棵，或者在合并的同时给出读路径论证。候选：
  - 两棵 channel activity 索引能否合成一棵（例如只保留 `content_activity`，`last_activity` 的排序改走别的路径）；
  - `channel_created_id` 与 `created_id` 是否需要并存。
- 更大的池子在 `events`（43%）。`events_order_type_seq` 和 `events_thread_origin_seq` 各占约 5.9%。

`scripts/pages-scenarios.ts` 已经可以复用：下一轮的索引合并方案只需在 `SCENARIOS` 里加一个 `setup`。

独立的小收获：`listOpen` 的 `status NOT IN (…)` 改成 `terminal = 0` 后可以走 `threads_open_created`，参考耗时从 13 ms 降到 8 µs。这不改 schema，可以单独做。

## 8. Round 171 复测（#378 候选 A，schema 14）

- 录制：`node scripts/perf-p99.ts --pages-save=<dir>`（480 个 Order，3 台 Host，2,265 次 COMMIT），回放 `node scripts/pages-scenarios.ts <dir> --only=control,narrow,replies`。
- 脚本修正：`threadsSql` 改为从录制快照里读 `threads` 的实际索引定义再重建，不再写死 schema 3 的索引表（schema 14 已删掉 `threads_closed_activity`，旧脚本直接报错）。

| 方案 | 帧数 | 页/COMMIT | 相对对照组 |
|---|---:|---:|---:|
| 基线（录制原样） | 50,478 | 22.29 | −0.8% |
| control（按录制 schema 重建） | 50,903 | 22.47 | — |
| narrow（标量只在列里，meta 只在其他字段变化时重写） | 50,870 | 22.46 | −0.06% |
| replies（回复移到 `thread_replies`） | 50,495 | 22.29 | −0.8% |
| narrow+replies | 50,837 | 22.44 | −0.1% |

结论：候选 A 记 **no-go**（判据要求 ≥ −5%）。原因与 §6 相同：页数由每次 COMMIT 触及的 b-tree 数量决定，只改标量的 UPDATE 很少单独出现。不改代码，脚本保留。
