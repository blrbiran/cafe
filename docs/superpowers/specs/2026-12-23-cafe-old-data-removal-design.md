# 删除旧数据代码（0.2.0 之后）

状态：设计稿，**未实现**。前提是 `npm view @blrbiran/cafe version` 已显示 0.2.0，在那之前不删任何代码（维护者 2026-12-23 的决定：0.2.0 是过渡版本，更旧的 Home 先经过它）。

## 目标

数据库的样子只写在一处。现在要知道一张表长什么样，得读完 `schemaV1`–`schemaV12`，其中有些表和触发器先建再删。删完之后：新 Home 一次建成最终结构；旧 Home 只认 0.2.0 留下的那一种状态。

不改变：协议、事件内容、已有数据、单向 JSONL 镜像。

## 已核对的事实

- 新 Home 和升级上来的 Home 现在走同一套步骤（`store.ts` 的 `initialize()`）。新 Home 到 14 时，最终结构里没有 `events_totals`、`origin_seq_max`、`replication_cursor`、`search_indexed` 以外的中间产物；`search_indexed` 仍被 `store/search.ts` 使用。
- **`user_version = 14` 不表示一次性工作都做完了。** 以下工作在版本号之外，各有自己的标记：
  - `startJournal()`：导入旧 JSONL，标记 `journalMirror = 1`，daemon 启动时同步完成。
  - `migrateStateFiles()`：八个 JSON 状态文件，标记 `stateFile:<名>`，值为 `migrated` 或 `corrupt:<原因>`。后者每次启动重试，对应状态的每次读取都报错。
  - `backfillParticipants()`：标记 `participantsBackfill = done`。
  - `backfillSearchIndex()`：按对话在 `search_backfilled_threads` 里打标记，后台分批。新对话也要等下次启动才有标记，所以**缺标记不能证明没有补完**。
- **团队同步状态的旧格式从不写回。** `Supervisor.migrateSyncState` 只在读取时转换（`version !== 2`），直到该团队下次写入。14 的 Home 里可能仍有旧格式。
- 非 daemon 进程（`cafe connector install/remove`）用 `migrate: false` 打开数据库，只走到 4。从未启动过 daemon 的 Home 会因此留下一个版本为 4 的库。
- 升级失败时，`recoverTrial` 已能回到上一个版本：新版在打开数据库时报错，库没有被改动，旧版继续运行并暂停该版本。

## 方案

### 1. 版本 15 是新的起点

`Store.initialize()` 只剩三种情况：

- 空库：在一个事务里执行 `createSchema()`，写入 15。daemon 和非 daemon 进程建出的完全一样，`SHARED_SCHEMA_VERSION` 取消。
- 14：只有 daemon（持有写租约）执行 `finishBridge()`，见下节，然后写入 15。非 daemon 进程遇到 14 时报错，请用户先启动 daemon。
- 其他低于 15 的版本：拒绝，错误码 `schema_too_old`，不改动文件。

`createSchema()` 是唯一写明表结构的地方，由 0.2.0 建出的最终结构得来。以后改结构照旧加一步：15 → 16。

不沿用 14 作起点，因为那样无法区分“0.2.0 做完了收尾”和“只跑到一半”，每次启动都要查一遍标记。升到 15 只查一次。代价是 0.2.0 打不开 15 的库；现有的更新流程在升级前会备份，可以恢复。

### 2. 从 14 到 15 的检查

`finishBridge()` 在一个事务里：

1. 要求 `journalMirror = 1`、`participantsBackfill = done`、没有 `stateFile:*` 为 `corrupt:`。任何一条不满足就拒绝，错误码 `bridge_unfinished`，说明缺哪一项。
2. 把 `state_team_sync` 里 `version !== 2` 的状态转换并写回。转换函数从 `Supervisor` 移到这一步，读取时不再转换。
3. 删除不再有人读的标记：`journalMirror`、`participantsBackfill`、`participantsBackfillCursor`、`participantsPruned`、`originAppliedBuilt`、`stateFile:*`。

两个错误的下一步相同：安装 0.2.0，运行 `cafe daemon start`，等 `cafe doctor` 通过，再升级。

### 3. 删除的代码

- `store.ts`：`schemaV1`–`schemaV12`、`ensureEventColumns` 的补列部分、`rebuildEventTotalsIfNeeded`、`buildOriginAppliedIfNeeded`、`pruneOrphanParticipantsOnce`、`repairRows`、`withFinalReport`、`upgradeRepairs`、`startJournal` 的导入部分、`importJournal`、`backfillParticipants`。
- `journal-import.ts`、`state-files.ts` 整个文件；`DaemonState.check` 里的 `corrupt:` 分支。
- `/api/health` 的 `finalReplyAtBackfilled`、`finalReportBackfilled`、`upgradeRepairFailed`。
- 只测这些步骤的测试；测试里拿 `importJournal` 造数据的，改用正常写入。

### 4. 保留的代码

- `prepareThreadHosts` 和 `backfillThreadHosts`：子机转为中心节点时仍要用，不是旧数据代码。
- 搜索索引的后台补全：没有可靠办法证明它做完了，删掉会让旧对话悄悄搜不到。它约 30 行，也能修复缺失的索引。
- 读旧事件和旧配置键的宽容处理：历史事件会一直存在，不属于这次范围。
- `stateSchema()` 每次打开时补建状态表的规则。

### 5. 发布检查

- `--upgrade-from published` 会自动变成从 0.2.0 升级，不用改。
- 新增一项：0.1.5 建的 Home 被拒绝，报 `schema_too_old`，数据库文件逐字节不变，回到 0.2.0 后仍能打开。

## 怎样证明没有弄坏

1. 删除之前，用 0.2.0 的代码生成两份结构记录作为固定样本：新 Home 的，和从 0.1.5 升级上来的 Home 的。记录内容是表、列（含顺序、类型、默认值）、索引和触发器。两份若有差别，先弄清差别是否影响代码，再决定 `createSchema()` 以哪份为准。
2. `createSchema()` 建出的结构必须与新 Home 的样本一致。
3. 从 0.2.0 升级的 Home：对话、机器、团队、搜索和附件都在；团队里被人停掉的成员保持停止。
4. 四种不满足的情况各有一个测试：被拒绝，且文件没有变化。
5. 页面写入量与 0.2.0 相比不增加。

## 风险

- 有人从 0.1.5 直接装新版。自动更新会失败并回到旧版，手动安装会看到上面的下一步。目前没有外部用户。
- 0.2.0 发布后如发现迁移缺陷，修复要出在 0.2.x，因此删除不要和 0.2.0 的修补挤在同一版。
