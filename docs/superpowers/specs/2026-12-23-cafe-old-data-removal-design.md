# 删除旧数据代码（0.2.0 之后）

状态：已实现（2026-12-23，0.2.0 上 npm 之后）。维护者的决定：0.2.0 是过渡版本，更旧的 Home 先经过它。

实现与下文不同的地方：

- `createSchema()` 只写入 `logId`、`journalMirrorRowid`、`searchRowid`。`threadHostsComplete` 和 `channelStatsBuilt` 由 daemon 第一次打开时自己写，预先写入会跳过它该做的检查。
- 检查和升级用同一个连接。只有要备份时才先关闭、复制、再打开：复制 SQLite 文件会丢掉本进程持有的锁。
- 两份结构样本（新建的和从 0.1.5 升级的）按名字比较完全一样，只有 `threads` 的列顺序不同，代码不依赖它。
- 被拒绝的库内容不变，但如果上次崩溃留下了 WAL，SQLite 关闭连接时会把它并入主文件，文件字节会变。没有为此多开一个只读连接。
- 第 2 节的检查多一项 `followupAtClose = 1`：0.2.0 在 `journalMirror` 之后才做完它。
- 用 `npm install -g` 升级后，旧程序已被覆盖。`cafe update rollback --restore` 现在会放回数据库副本，并写明要装回哪个版本。
- `cafe connector install` 也改为先打开数据库，再替换已装的文件。

## 目标

数据库的样子只写在一处。现在要知道一张表长什么样，得读完 `schemaV1`–`schemaV12`，其中有些表和触发器先建再删。删完之后：新 Home 一次建成最终结构；旧 Home 只认 0.2.0 留下的那一种状态。

不改变：协议、事件内容、已有数据、单向 JSONL 镜像。

## 已核对的事实

- 新 Home 和升级上来的 Home 现在走同一套步骤（`store.ts` 的 `initialize()`）。新 Home 到 14 时，最终结构里已没有 `events_totals`、`origin_seq_max`、`replication_cursor`。`journal_export` 还在，但只剩一处旧回退读取和一处删除。
- **`user_version = 14` 不表示一次性工作都做完了。** 以下工作在版本号之外，各有自己的标记：
  - `startJournal()`：导入旧 JSONL，标记 `journalMirror = 1`，daemon 启动时同步完成。读不出来的文件只记日志、跳过，标记照写，所以标记不证明每个文件都已导入；这是接受的限制。
  - `migrateStateFiles()`：八个 JSON 状态文件，标记 `stateFile:<名>`，值为 `migrated` 或 `corrupt:<原因>`。后者每次启动重试，对应状态的每次读取都报错。
  - `backfillParticipants()`：标记 `participantsBackfill = done`。
  - `backfillSearchIndex()`：按对话在 `search_backfilled_threads` 里打标记，后台分批。新对话也要等下次启动才有标记，所以**缺标记不能证明没有补完**。
- 另有几处没有列在版本号里的一次性工作：`rebuildWithoutRowid`、`finishFollowupProjection`（`followupAtClose`）、`prepareChannelStats`（`channelStatsBuilt`）、`legacyHistoryReplay376`（只在子机）、`dropRegistryCache`、`bootstrapRosterWriteScopes`。
- **建库步骤还写入运行必需的行，不只是表。** `logId` 只在 `schemaV5` 里生成，缺了它日志同步直接报错；`journalMirrorRowid` 第一次写入在 `startJournal` 的导入部分，缺了它，崩溃后未导出的事件不会补写到 JSONL。`searchRowid` 和 `threadHostsComplete` 也由建库步骤写入，但缺失时有回退。
- **团队同步状态的旧格式从不写回。** `Supervisor.migrateSyncState` 只在读取时转换（`version !== 2`），直到该团队下次写入。14 的 Home 里可能仍有旧格式。
- 非 daemon 进程（`cafe connector install/remove`）用 `migrate: false` 打开数据库，只走到 4。从未启动过 daemon 的 Home 会因此留下一个版本为 4 的库。
- 自动更新失败时，`recoverTrial` 能回到上一个版本：新版在打开数据库时报错，旧版继续运行并暂停该版本。例外：库已升级、又已连上别的机器之后才失败，会保留新版。
- 子机被暂停后不会自己重试，要等中心节点换版本，或有人执行 `cafe update follow`。
- **只有自动更新会在升级前备份。** 中心节点和单机通常用 `npm install -g` 升级，这条路径没有备份。

## 方案

### 1. 版本 15 是新的起点

`Store.initialize()` 只剩三种情况：

- 空库：在一个事务里执行 `createSchema()`，写入 15。daemon 和非 daemon 进程建出的完全一样，`SHARED_SCHEMA_VERSION` 取消。
- 14：只有 daemon（持有写租约）执行 `finishBridge()`，见下节，然后写入 15。非 daemon 进程遇到 14 时报错，请用户先启动 daemon。
- 其他低于 15 的版本：拒绝，错误码 `schema_too_old`，不改动文件。

`createSchema()` 是唯一写明表结构的地方，由 0.2.0 建出的最终结构得来（不含 `journal_export`）。它同时写入必需的行：`logId`、`journalMirrorRowid = 0`、`searchRowid = 0`、`threadHostsComplete`、`channelStatsBuilt`。以后改结构照旧加一步：15 → 16。

不沿用 14 作起点，因为那样无法区分“0.2.0 做完了收尾”和“只跑到一半”，每次启动都要查一遍标记。升到 15 只查一次。代价是 0.2.0 打不开 15 的库，所以升级前必须有备份，见下节。

### 2. 从 14 到 15 的检查

先用只读连接读版本号，需要拒绝时就在这里拒绝，不让普通打开去整理旧的 WAL。

当前没有自动更新留下的备份时，daemon 先用 `backUpDatabase` 备份一份，日志写明位置；备份失败就不升级。然后 `finishBridge()` 在一个事务里：

1. 要求 `journalMirror = 1`，并且八个 `stateFile:*` 标记**全部存在且等于 `migrated`**。不满足就拒绝，错误码 `bridge_unfinished`，说明缺哪一项。标记为 `corrupt:` 时，错误里写出文件名和原因，请用户修好或移走该文件。
2. 把 `state_team_sync` 里 `version !== 2` 的状态转换并写回。转换函数从 `Supervisor` 移到这一步，读取时不再转换。
3. 删除不再有人读的标记：`journalMirror`、`participantsPruned`、`originAppliedBuilt`、`stateFile:*`；删除 `journal_export` 表。

不检查参与者索引：它和搜索索引一样保留后台补全，坏记录不应该拦住整个升级。

两个错误的下一步：安装 0.2.0，运行一次 `cafe daemon start`，再升级。不写“等 doctor 通过”，因为 doctor 不检查这些标记。跟随中心节点的子机，最后一步是 `cafe update follow`。

`cafe connector remove` 要先确认数据库能打开，再停连接器，否则会停在一半。

### 3. 删除的代码

- `store.ts`：`schemaV1`–`schemaV12`、`ensureEventColumns` 的补列部分、`rebuildEventTotalsIfNeeded`、`buildOriginAppliedIfNeeded`、`pruneOrphanParticipantsOnce`、`repairRows`、`withFinalReport`、`upgradeRepairs`、`startJournal` 的导入部分、`importJournal`、`journal_export` 的回退读取、`finishFollowupProjection`、`rebuildWithoutRowid`。后两项在 daemon 启动时同步完成，且排在 `startJournal` 前后（`daemon.ts` 里紧挨着），0.2.0 启动过一次就已做完。
- `journal-import.ts`、`state-files.ts` 整个文件；`DaemonState.check` 里的 `corrupt:` 分支。
- `/api/health` 的 `finalReplyAtBackfilled`、`finalReportBackfilled`、`upgradeRepairFailed`。
- 只测这些步骤的测试；测试里拿 `importJournal` 造数据的，改用正常写入。

### 4. 保留的代码

- `prepareThreadHosts` 和 `backfillThreadHosts`：子机转为中心节点时仍要用，不是旧数据代码。
- 搜索索引和参与者索引的后台补全：没有可靠办法证明做完了，删掉会让旧对话悄悄搜不到。代码不多，也能修复缺失的索引。
- `dropRegistryCache`：子机转为中心节点时仍要用，不是旧数据代码。
- `prepareChannelStats`：频道统计是可重建的派生数据，这是它的重建入口。
- `legacyHistoryReplay376` 和 `bootstrapRosterWriteScopes`：前者关系到还没结案的 #376，后者是运行中的规则，都不在这次范围内。
- 读旧事件和旧配置键的宽容处理：历史事件会一直存在，不属于这次范围。
- `stateSchema()` 每次打开时补建状态表的规则。

### 5. 发布检查

- `--upgrade-from published` 会自动变成从 0.2.0 升级，不用改。
- 新增一项：0.1.5 建的 Home 被拒绝，报 `schema_too_old`，数据库内容不变，回到 0.2.0 后仍能打开。

## 怎样证明没有弄坏

1. 删除之前，用 0.2.0 的代码生成两份结构记录作为固定样本：新 Home 的，和从 0.1.5 升级上来的 Home 的。记录内容是表、列（含顺序、类型、默认值）、索引、触发器，以及 `kv` 里的键。两份若有差别，先弄清差别是否影响代码，再决定 `createSchema()` 以哪份为准。
2. `createSchema()` 建出的结构必须与新 Home 的样本一致。
3. 从 0.2.0 升级的 Home：对话、机器、团队、搜索和附件都在；团队里被人停掉的成员保持停止。
4. 每种拒绝的情况各有一个测试（版本过低、缺标记、状态文件损坏、非 daemon 进程遇到 14）：被拒绝，且内容没有变化。
5. 崩溃在“事件已提交、尚未写出 JSONL”之间，重启后会补写。
6. 失败、修好、再试、回退：恢复的是最近一份备份（`restorableBackup`，Round 184 已修）。
7. 页面写入量与 0.2.0 相比不增加。

## 风险

- 有人从 0.1.5 直接装新版。自动更新会失败并回到旧版，手动安装会看到上面的下一步。目前没有外部用户。
- 0.2.0 发布后如发现迁移缺陷，修复要出在 0.2.x，因此删除不要和 0.2.0 的修补挤在同一版。
