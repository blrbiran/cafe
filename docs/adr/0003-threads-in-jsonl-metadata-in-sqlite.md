# Thread 内容存 JSONL 文件，SQLite 只存元数据

每个 Thread 的完整事件（Order、Routing Decision、ack、心跳、Reply、decline、取消）以追加方式写入 `~/.cafe/sessions/<YYYY-MM-DD>/<threadId>.jsonl`，经过的每个 Daemon 各写一份；SQLite 只存 Registry 缓存与 Thread 元数据（参与方、状态、时间戳、文件路径、摘要）。做法与 oh-my-pi / codex 的会话存储一致：消息正文便于人和 agent 直接 grep/阅读、追加写对崩溃友好，而列表查询仍走索引。

## Consequences

- 同一 Thread 在多个 Daemon 上各有一份副本，不保证彼此完全一致；以各自观察到的事件为准。
- 全文检索需要扫描文件，v1 不提供。

## 修订（Round 95，2026-12-08，用户拍板）：SQLite 唯一权威，JSONL 是单向镜像

Round 84–85 已把事件权威迁到 SQLite（`events` 表），JSONL 曾作为「历史来源」双向同步（每次访问 `stat` 文件、签名变化就重新导入）。Round 95 起：

- `cafe.db` 是唯一权威；`~/.cafe/sessions/<date>/<threadId>.jsonl` 由 daemon 的镜像（`journal-mirror.ts`）按 `events.rowid` 异步追加，通常落后数据库几十毫秒，人和 agent 仍可直接 `grep`/阅读，不需要敲命令导出。
- 运行时不再读回文件：手工修改或追加文件**不会**改动数据库。升级到本版本时，旧 home 的文件一次性导入（只补数据库里没有的事件）。
- 镜像崩溃后按文件尾部的最后一个 event id 续写，不重不漏；写失败会重试，`/api/health` 的 `exportLagSeq`、`exportFailures`、`mirrorRetrying` 反映积压与失败。
- 全文检索由 SQLite FTS 提供（Round 93），不再扫描文件。
