# Cafe 架构演进总纲 v11（Round 95）

日期：2026-12-08。**§9 评审（3 CRITICAL / 12 IMPORTANT / 9 MINOR）全部采纳，§9 优先于 §3–§5；P1 as built 见 §3.7。** 前篇：[v10](2026-12-08-cafe-architecture-master-plan-v10-design.md)、[Round 94 账本](../plans/2026-12-08-round-94-execution.md)、[分组提交 §7](2026-12-08-group-commit-design.md)。状态：草案 → 独立评审（§9）→ 实现。

## 0. 用户拍板（2026-12-08，Round 95）

1. 优先级不变：性能 > 技术债少 > 算法好 > 好维护 > 代码量少；目标是整体最优、少人工干预。
2. **JSONL 改为单向、异步的实时镜像**：SQLite 是唯一权威；文件只由镜像写，运行时不再读回，手工改文件不再回流到数据库；文件落后数据库 ≤ 约 100 ms。不做「敲命令才导出」。旧文件作为一次性磁盘迁移导入。
3. **daemon 自有状态文件并入 SQLite**（没有人手工编辑这些文件）。
4. **跨回调分组提交**，并且全 daemon 只有一条写路径；COMMIT 前发生的进程启停可以接受（fail-stop 后由重启对齐）。
5. **不做 worker 限定范围 token**：ADR-0008 补一节结案；只保留环境卫生。

## 1. 测绘（只读，对码）

### 1.1 JSONL 现状（`store.ts`、`journal-import.ts`、`journal-append.ts`）

- 文件仍被当作「历史来源」，是**双向**同步：`ensureImported` 在 15 处读写入口各做一次 `statSync`，签名变化就把文件重新导入（`importFile`/`importPage`/`importOffsetOf`，前缀哈希、偏移续读、`externalAppends`）。
- 导出在 COMMIT 后的回调里同步执行：`SELECT seq,json … seq > export_seq` → `AppendFds.append`（`stat` + `fstat` + `write` + `fstat`，新文件 `open`，LRU `close`），都在事件循环上。Round 94 剖析：约占 CPU 10%。
- 为导出维护的状态：`journal_export` 7 列（`export_seq`、三种签名、`import_offset`、`imported_size`）、`pendingWatermarks`、`flushWatermarks`（每个事务开头写一次）、`confirmedSignatures`、`imported`、`exportsQueued`、`exportLagSeq/exportLagRows/seedExportLag/syncExportLag/adjustExportLag/exportLagForThread`。
- 每次追加还要 `INSERT … ON CONFLICT DO UPDATE journal_export`（每事件一次写）。
- `store.ts:160` 的注释说「权威是 JSONL（已 fsync），所以 SQLite 用 `synchronous=NORMAL`」——**不成立**：权威早已是 SQLite，JSONL 追加没有 fsync。持久性的依据需要重新陈述（§3.6）。
- 测试：29 个文件直接读写 `.jsonl`，其中一部分写文件来构造夹具（依赖「改文件会回流」）。

### 1.2 daemon 自有状态文件

| 文件 | 所有者 | 写法 | 读者 |
| --- | --- | --- | --- |
| `baristas.json` | Supervisor（specs） | `writeAtomic` | 仅 Supervisor |
| `baristas.runtime.json` | Supervisor（存活进程组，用于重启后收割） | `writeAtomic` | 仅 Supervisor |
| `team-write-scopes.json` | Supervisor | `writeAtomic(…, true)` | 仅 Supervisor |
| `team-sync.json` | Supervisor（`syncStates`，A6 按 stat 签名缓存） | `writeAtomic(…, true)` | 仅 Supervisor |
| `team-sync.dropped.json` | Supervisor（归档） | `writeAtomic(…, true)` | 无（只归档） |
| `team-relocations.json` | Supervisor | `writeAtomic(…, true)` | 仅 Supervisor |
| `teams.json` | `RosterBook` | `persistRosterFile` | 仅 RosterBook |

`runtime-probes.json` 是运行时探测的缓存（丢了只会重探），不是状态，**不迁**。CLI、pi 扩展、Web 都不读这些文件（`grep` 核对）。

### 1.3 写路径

- 只有记录事件走 `store.group()`（微任务提交，同一回调内共用一次 COMMIT）；其余写（`putThread`、注册表、主体、主机、pending、跟进投影外的 meta 刷新等，store.ts 18 处 `this.transaction`）各自立即 COMMIT。
- 闸门只在 `inGroup` 时扣住出站字节；普通事务的写在 COMMIT 后才返回，所以无需扣。

### 1.4 死表

`order_facts`、`order_deliveries`、`thread_journal`、`subthread_closed`、`projection_meta`、`event_offsets`：全仓只有建表语句、`thread_journal` 的补列，以及 `deleteThreads` 里的 DELETE；没有任何读或插入（Round 85 起 `events` 是唯一读模型）。每删一个 Thread 白跑 4 条 DELETE。

## 2. 规则（沿用 v10 §2，新增两条）

1. **一个权威**：daemon 的持久状态只在 `cafe.db`；文件只作为单向导出（JSONL 镜像）或缓存（运行时探测）。
2. **一条写路径**：daemon 的 Store 打开分组后，任何顶层写都加入当前组；COMMIT 只在组边界发生。

## 3. 阶段 P1：JSONL 单向异步镜像（`journal-mirror.ts`）

### 3.1 形状

- 新模块 `JournalMirror`，由 Store 持有，**惰性启用**：只有本 Store 追加过事件（或显式 `drainJournal()`）才排程；Connector CLI 等只读/只写主体的 Store 不会启用。
- **游标**：全局 `events.rowid` 水位（kv `journalMirrorRowid`），与搜索追赶同一模式。删除 Thread 后若水位高于 `MAX(rowid)` 则下调（SQLite 会复用 `max(rowid)+1`，§2.6 同款）。
- **排程**：追加提交后（`afterCommit`）调用 `mirror.kick()`；若没有排程，则 `MIRROR_DELAY_MS`（默认 25 ms）后跑一批。一批：`SELECT rowid, thread_id, seq, json FROM events WHERE rowid > ? ORDER BY rowid LIMIT 2000` → 按 Thread 分组 → 每个文件一次异步追加 → 全部完成后在内存推进游标 → 还有就立即下一批。同一时刻最多一批在跑，所以每个文件内的顺序就是 seq 顺序。
- **文件路径**：`journal_export(thread_id, file)` 只保留这两列。追加时只在内存映射没有该 (thread, file) 时 upsert（每 Thread 每进程一次，不再每事件一次）。镜像按 thread_id 读映射（内存缓存，缺失时查表）。
- **异步 I/O**：`fs.promises` 的 `open('a')`/`write`/`close` 走 libuv 线程池；主线程只做一次 SQL 读和字符串拼接。句柄 LRU（64）保留；不再每次写前 `stat` 路径（文件只由镜像写；删除经由镜像自己的队列）。
- **崩溃后不重不漏**：进程内第一次打开某文件时读它末尾 ≤64 KiB，找到最后一条完整行的 `eventId`，查出它的 seq，本进程对该 Thread 只写 seq 更大的行；末尾若是断行，先补一个换行。游标持久化：随下一个写事务顺带写入（`journal_export` 不再需要逐 Thread 水位），`close()` 时写一次。崩溃丢失的游标进度只会让镜像重扫，尾部校验保证不重复。
- **失败**：某文件写失败 → `exportFailures++`、记日志；该 Thread 进入内存重试表（记住已确认写入的 seq），游标照常前进，重试表按指数退避（≤30 s）用 `thread_id = ? AND seq > ?` 补写。进程重启后重试表丢失，由「打开时尾部校验」在该 Thread 下次被写时补齐；`/api/health` 报告重试表大小。
- **删除 Thread**：行在事务里删；提交后 `mirror.remove(file)` 排进同一队列（先等该文件在途写完成，再关闭句柄、`rm`、删空目录）。
- **关闭**：`Store.close()` 停止排程、关闭句柄并写游标；未镜像的行在下次打开时补写。daemon 的 `stop()`（异步）先 `await store.drainJournal()`。测试读文件前 `await store.drainJournal()`。
- **指标**：`exportLagSeq` 语义改为「镜像落后的行数」= `MAX(rowid) - 游标`（O(1)），字段名不变；新增 `mirrorRetrying`。

### 3.2 删除

`ensureImported`（15 处调用）、`syncFromJournal`、`importFile`/`importPage` 的运行时路径、`importOffsetOf`、`exportSeparator`、`exportEvents`、`exportedSeq`、`flushWatermarks`、`pendingWatermarks`、`confirmedSignatures`、`imported`、`exportsQueued`、导出积压五个方法、`externalAppends`/`importSkipped`/`importConflicts` 的运行时计数、`journal-append.ts`（并入镜像）、`prefixHash`/`statSignature`/`fileStatSignature`/`journalIoStats`、`journal_export` 的 5 个旧列（`ALTER TABLE … DROP COLUMN`）。

### 3.3 一次性迁移（磁盘迁移保留，§v10 0.2）

- `Store.importJournal(file)`：把一个文件中**数据库里还没有**的事件加进来（`INSERT OR IGNORE` 语义，按 `event_id` 幂等；数据库是权威，已有行不被文件覆盖）；分页 2 MiB；报告跳过/冲突。迁移和测试夹具共用这一个入口。
- daemon 启动时若 kv `journalMirror` 未置位：遍历 `sessions/*/*.jsonl` 逐个 `importJournal`（记日志：文件数、导入行数、耗时），再把游标设为「最早的未导出行」的 rowid − 1（`journal_export.export_seq` 在删列前读一次；没有行时取 `MAX(rowid)`），然后置位。之后不再读文件。
- 旧 `thread_journal.authority` 补列一并删除（死表，§3.4）。

### 3.4 顺带：死表

启动时 `DROP TABLE IF EXISTS` §1.4 的 6 张表，删掉建表语句与 `deleteThreads` 的 4 条 DELETE。

### 3.5 门禁

- 计数：一次本地往返（7 事件）期间主线程同步文件调用（`openSync/writeSync/fstatSync/statSync` 针对 `sessions/`）= 0（用 `fs` 打桩计数）。
- 镜像正确性：并发写多个 Thread 后 `drainJournal()`，每个文件的行 = 该 Thread 的行，按 seq；崩溃模拟（游标落后 + 文件已有部分行）后无重复；断行修补；删除 Thread 后文件消失、同 id 重建后从头写；写失败进入重试并最终补齐（变异：去掉尾部校验应失败）。
- 迁移：旧格式 home（文件有、库无）启动后行齐全；库有文件无的行不被覆盖；只跑一次。
- 交错 A/B（`perf-p99` 全量 ≥3 对）。

### 3.6 持久性陈述（修正注释）

权威是 SQLite（WAL）。`synchronous=NORMAL`：进程崩溃不丢已提交事务；断电/内核崩溃可能丢最后若干个已提交的组。P3 之后实测 `FULL` 的代价（每组一次 fsync）：交错 A/B 吞吐损失 ≤5% 则改为 `FULL`，否则保持 `NORMAL` 并把这段陈述写进注释与 handoff，等用户决定。

## 4. 阶段 P2：daemon 状态文件并入 SQLite

- `store/docs.ts` `StateDocs`：`get<T>(name, fallback)` 返回深拷贝（与 A6 的调用方约定一致：调用方会改返回对象），`set(name, value)` 在事务内写 `kv`（键 `doc:<name>`）并更新内存缓存（**提交后**才更新缓存？——同一连接内读写一致，ROLLBACK 时缓存需回退：写入时把旧值登记到回滚钩子；或缓存只在 `afterCommit` 后替换，事务内读走 SQL。实现取后者，简单可证）。
- **迁移**：`get` 时 kv 无此键且旧文件存在 → 解析旧文件、写入 kv、把文件改名为 `<name>.migrated`（保留备份，不删）。格式校验沿用原有的（坏文件照旧报错）。
- Supervisor：构造参数新增 `docs?: StateDocs`；daemon 传入自己 Store 的 `docs`；独立构造（测试）时自开一个 Store 并在 `stopAll/close` 时关闭。7 个文件的读改写全部改走 `docs`（`mutate(name, fn)` 一处实现）。A6 的 stat 签名缓存删除。
- `RosterBook`：`load/save` 改走 `docs("teams")`；`persistRosterFile` 仅剩的调用方若只有它，则一并删除。
- 门禁：`team-*`、`supervisor*`、`v4-31-running-roster`、`team-relocate`、`team-sync-recovery` 全绿；迁移用例（旧文件 → kv，文件改名）；测试中直接读写这些文件的地方改为读写 docs（写一个测试辅助 `readDoc/writeDoc(home, name)`）。

## 5. 阶段 P3：单一写路径 + 跨回调分组

- `Store.enableGroupCommit({ onCommitted, onFailed })`：由 daemon 调用；之后**顶层 `transaction()` 等同 `group()`**。未启用的 Store（Connector CLI、单元测试直接构造的 Store）保持「顶层事务立即 COMMIT」。
- **提交点**：模块加载时保存真实 `setImmediate`（vitest 假计时器不影响）；组打开时排一次 `setImmediate(commitGroup)`——同一轮事件循环 poll/timers 阶段里的多个回调共用一次 COMMIT。
- **上限**：进入 `group()` 时若当前组已持有 ≥ `GROUP_MAX_UNITS`（512 个顶层单元）或已开 ≥ `GROUP_MAX_MS`（5 ms），先 `commitGroup()` 再开新组。闸门持有时长因此有上界（加上单个回调自身的同步时长）。
- **不变**：savepoint 语义、提交后回调、`draining` 期间的写各自提交（不重新开组，避免再入）、fail-stop（COMMIT 失败或整体回滚 → `onFailed`）、`close()` 前 `commitGroup()`。
- **出站**：Peer 帧、HTTP 响应、SSE 已经过闸门；P2 之后组内不再有文件副作用；进程启停按 §0.4 接受。
- **新增指标**：`/api/metrics` 增加 `groupCommits`、`groupUnitsMax`、`gateHoldMsMax`（滑动窗口内最大值）。
- 门禁：`group-commit` 全绿；新用例：两个不同 timers 回调里的写共用一次 COMMIT；超过上限时提前提交；未启用的 Store 行为不变；六个多 Host 文件 × 4 路并行 ≥2 轮与 main 对照；交错 A/B ≥3 对。之后做 §3.6 的 `FULL` 实测。

## 6. 阶段 P4：Identity / Teams 服务（v9 S4/S5，条件执行）

按 v9 规则（依赖 ≤15，否则再拆、不留转发）。P2 之后 Teams 的状态归属是 `StateDocs` + `RosterBook`，先写依赖清单；超过 15 就记录并推迟，不硬拆。

## 7. 阶段 P5：worker token 结案

- ADR-0008 补「Round 95：限定范围 worker token 不做」：在 loopback 视为同一用户的前提下，它只增加签发/吊销/持久化的债而不增加隔离；真正的隔离（独立系统用户/沙箱，或 daemon 不信任 loopback）另开 ADR。
- 环境卫生现状核对：`WORKER_IDENTITY_VARS` 已剥离 `CAFE_TOKEN`、`CAFE_TEAM_*`、connector 身份等（v9 评审 M2 的 `CAFE_TEAM_*` 问题已覆盖）；补一个用例钉住「daemon 环境里的每个身份变量都不进 worker」。不改成前缀白名单（worker 侧的调参变量有 30 多个，白名单本身就是要维护的债）。

## 8. 明确不做 / 等人

- 不做：协议语义、TLS 信任、授权规则、用户可见文案（除镜像落后与迁移日志）的改变。
- 等人：`synchronous=FULL` 若损失 >5%（§3.6）；teams G2/G3；`team-sessions` 负载偶发。

## 9. 独立评审（2026-12-08，`ecc:architect`，只读对码，全部采纳）

| # | 级别 | 发现 | 处置 |
| --- | --- | --- | --- |
| C1 | CRITICAL | 镜像与 daemon 共用连接，会读到开着的组里未提交的行；P3 后窗口更大（写出将被回滚的行、游标越过将被复用的 rowid） | 镜像每次同步读之前检查 `db.isTransaction`，开着就停下，由下一次 COMMIT（`mirror.committed()`）唤醒 |
| C2 | CRITICAL | Supervisor 在同进程自开第二个连接：`busy_timeout` 是主线程同步睡眠，P3 的组持锁到 `setImmediate`，会死等 5 s 后 SQLITE_BUSY | P2：`docs` 为必选参数，同进程只用一个连接 |
| C3 | CRITICAL | `mirror.stop()` 在异步 I/O 未完成时关闭 fd，编号复用后写入落到别的文件 | `stop()` 等进行中的一批结束后同步关闭；`handle()` 在已停止时拒绝新 fd |
| I1 | IMPORTANT | rowid 复用：批末覆盖了期间的 clamp；clamp 用了组内后续追加后的 end | clamp 值在删除事务内取；一批的游标取 `min(批末, 期间最低 clamp)` |
| I2 | IMPORTANT | 尾部校验：末行 >64 KiB 会整段重写；未知 id 只记日志不截断；断行被保留 | 分块回读到一整行；未知 id → 原文件改名 `.orphaned-<ts>` 后重写；断行截断到最后一个换行 |
| I3 | IMPORTANT | 迁移放在每个 Store 构造里（connector CLI 也会跑）；删列阻止回退 | 迁移只在 daemon 启动时（`Store.startJournal`，持写者租约）；**不删旧列** |
| I4 | IMPORTANT | 迁移全量读文件；游标取最早未导出行会让所有 Thread 重放 | 只导入签名变化的文件；落后的 Thread 进入镜像的 heal 集合，游标 = `MAX(rowid)` |
| I5 | IMPORTANT | glob 会导入孤儿文件、漏掉非标准路径 | 按 `threads` 行的 `meta.file` 遍历，文件名须与 Thread id 一致 |
| I6 | IMPORTANT | P3 上限只在 `group()` 检查，只读回调的响应也被扣；在上限处提交会在调用栈内再入 | P3：只在深度 0 检查上限，`outboundGate.defer` 也检查；先测量跨回调分组是否优于微任务提交，不显著就不做 |
| I7 | IMPORTANT | 部分 Supervisor 写必须先于进程副作用落盘（撤权 + kill、relocation、写权限 worker 的 pgid） | P2/P3：`store.commitNow()` 屏障，在这些点之前调用 |
| I8 | IMPORTANT | StateDocs「提交后替换缓存、事务内读 SQL」慢且会丢更新 | P2：写穿透 + 按 savepoint 截断的撤销日志，COMMIT 时并入，ROLLBACK 丢弃 |
| I9 | IMPORTANT | savepoint 回滚后内存副本（RosterBook、relocationState、rosterWriteScopes）领先数据库 | P2：docs 为唯一副本，或只在提交后更新内存 |
| I10 | IMPORTANT | 清单漏了 `team-path-grants.json`；artifacts 的 `rm`/`move`、operator key 改名都在 COMMIT 前 | P2 纳入 grants；artifacts `rm` 改为提交后；operator key 用 `commitNow()`；`config.yml`/`operator.key` 明确不迁 |
| I11 | IMPORTANT | 重启后只有追加才触发镜像，空闲 Host 的积压不写 | `startJournal()` 结束时 `lag > 0` 就 kick |
| I12 | IMPORTANT | spec 说 `daemon.stop()` 是异步的；实际同步 | 保持同步（见 §3.7：停止时不 drain） |
| M1–M9 | MINOR | §1.4 描述已删的代码；`exportLagSeq` 是 rowid 差（近似）；迁移边角（库内独有行排在导入行之前）；P3 持锁饿死 CLI；SSE 闸门下 `write` 恒为 true；假计时器；外部删除的文件仍被写到旧 inode；VACUUM 会重编 rowid；RosterBook「持久 put 失败即抛」语义变为 fail-stop | 文档更正；`exportLagSeq` 注明近似；VACUUM 禁用写进注释；其余在 P2/P3 处理或记录 |

### 3.7 P1 as built（与 §3 的差异）

- 迁移入口是 `Store.startJournal()`（daemon 构造时调用）；普通 `new Store()`（connector CLI、测试）从不导入、从不读文件。
- **停止时不 drain**：试过在 `runDaemon` 的清理里 `await drainJournal()`，它改变了停止时序，暴露出测试里 undici 复用旧 daemon keep-alive 连接的问题；把关 server 提前又会让 daemon 把断开的 agent 当离线处理。最终：停止只写游标、关闭句柄，剩余行由下次 `startJournal()` 按游标 + 文件尾部续写（已有用例）。
- `journal_export` 新建时只有 `(thread_id, file, updated_at)`；旧 home 保留旧列不用。
- `Store.logMessage` 之前从未接线（导出失败日志一直丢失），现在接到 daemon 日志。
- 删除：`journal-append.ts`、`export-lag`/`append-fds`/`append-io-cost` 三个测试文件，`journal-import.ts` 的签名/前缀哈希/IO 计数；新增 `journal-mirror.test.ts`（14 例，尾部校验做了变异验证）。

## 10. 实测与决定（Round 95 实施中）

### 10.1 P1 交错 A/B（`perf-p99` 全量：10k 历史、50 标签页、3 Host、480 单；main ↔ round-95 P1，3 对，外部负载 13–16）

| 对 | 臂 | 单/秒 | 往返 p50 | 往返 p99 | snapshot p50 |
| --- | --- | ---: | ---: | ---: | ---: |
| 1 | main | 79.5 | 129.9 | 241.9 | 203.8 |
| 1 | P1 | 92.5 | 113.9 | 189.9 | 185.5 |
| 2 | main | 74.5 | 139.4 | 304.9 | 219.8 |
| 2 | P1 | 97.6 | 107.5 | 171.4 | 178.4 |
| 3 | main | 80.2 | 132.5 | 224.7 | 229.0 |
| 3 | P1 | 92.8 | 113.5 | 197.9 | 179.6 |

三对方向一致：吞吐 +16 ~ +31%（中位 79.5 → 92.8），往返 p50 −12 ~ −23%，p99 −12 ~ −44%。

### 10.2 P3 探针：跨回调分组更慢 → 不做

在 P1 之上只把分组提交点从 `queueMicrotask` 改为 `setImmediate`（评审 I6：先量再做），与 P1 交错 3 对：

| 对 | 臂 | 单/秒 | 往返 p50 | 往返 p99 |
| --- | --- | ---: | ---: | ---: |
| 1 | setImmediate | 74.3 | 137.5 | 327.6 |
| 1 | P1 | 97.6 | 109.0 | 168.3 |
| 2 | setImmediate | 83.9 | 123.8 | 199.4 |
| 2 | P1 | 89.0 | 118.1 | 279.9 |
| 3 | setImmediate | 82.3 | 128.8 | 203.2 |
| 3 | P1 | 91.6 | 112.8 | 190.1 |

吞吐 3/3 更低、往返 p50 3/3 更高。原因：组持有到 check 阶段，闸门扣住出站字节的时间随之变长，同一轮里先到的回调要等后到的回调做完才放行；省下的 COMMIT（每次约 250 µs）抵不过排队。**结论：P3（跨回调分组 + 单一写路径）不做**，分组保持「同一回调一次 COMMIT」。

### 10.3 P2 随之不做（本轮）

P2 的主要理由是给 P3 扫清「COMMIT 前不得有未经闸门的文件副作用」这一前提（§0.4、评审 C3/I7/I10）。P3 不做之后，这些文件写仍在各自的同步回调里先于返回完成，现状正确；而按评审 I8/I9 正确实现 StateDocs 需要写穿透 + savepoint 撤销日志，再加 Supervisor 的必选 `docs` 依赖和约 10 个测试文件的改写——没有性能收益，技术债大致持平。记为**下一轮可选项**，等用户决定是否仍要「一个权威」本身。

### 10.4 `synchronous=FULL` 的代价（§3.6）→ 保持 NORMAL，等用户

在 P1 之上只改 `PRAGMA synchronous = FULL`，与 NORMAL 交错 3 对：吞吐 79.6/73.7/66.7 对 83.3/85.5/87.9 单/秒（−4% / −14% / −24%，中位 −14%），往返 p99 247/318/358 对 263/221/219 ms。超过 §3.6 的 5% 门槛，**保持 NORMAL**。注意：macOS 上 FULL 的 `fsync` 也不刷盘缓存（要 `PRAGMA fullfsync`，更贵），所以 FULL 在本机并不等于断电安全。持久性陈述已写进 `store.ts` 的 PRAGMA 注释：进程崩溃不丢已提交数据，断电/内核崩溃可能丢最后若干组。

### 10.5 其他探针

- **关闭 WAL 自动检查点**（`wal_autocheckpoint = 0`，上界探针）：吞吐持平或更差（WAL 变长后读变慢）。COMMIT 的成本不在检查点，在每次写的页数。不做。
- **重复索引**：`events_thread_seq(thread_id, seq)` 与 `UNIQUE(thread_id, seq)` 的自动索引完全相同，每次追加写两份 B 树；Round 93 的计划审计只看「有没有计划用到」，计划恰好选了有名字的那个。已删除（`DROP INDEX IF EXISTS`），全库再扫一遍前缀/重复索引只剩这一对。交错 A/B 在噪声内（不宣称吞吐收益）。
- **`threadFile` 每建一个 Thread 一次同步 `mkdirSync`**（剖析 0.6%）：改为每个日期目录每进程一次。
- 剖析（P1 之后，全量窗口）：COMMIT 16.5%、`writev` 5.9% + 4.2%、压测进程自身 12%；下一个杠杆仍是「每次 COMMIT 写的页数」（`threads` 10 个索引、`putThread` 每事件一次）。
