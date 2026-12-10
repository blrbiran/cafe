# Cafe v20 Home 变更互斥

#319 · Round 108 · 协议 7，schema 12。接续 [B 托管升级设计](2026-12-10-cafe-v20-b-managed-update-design.md) 与 [B1 写入口规格](2026-12-11-cafe-v20-b1-writer-entry-design.md)。

## B1b 首片

当前 `apply` 使用进程异常退出后仍在的 `update.lock`，`rollback` 没有共用锁。新 `apply`、`rollback` 与 Connector 安装和移除按规范化 Home 共用独立于业务库和 daemon 租约的变更锁。业务 daemon 在线时，Connector 日常安装和移除仍可执行。拒绝已有旧锁并给出路径，只接受 `ENOENT` 为没有旧锁。旧 CLI 启动于新操作期间的情况由部署隔离解决，同用户旧包仍可绕过新锁。旧锁没有可验证的存活身份，保留原件供人工确认。

在 Home 中保留一个 SQLite sidecar 文件，以 `BEGIN IMMEDIATE` 持锁。抽取现有 daemon 租约的文件锁机制，共用规范路径、文件类型检查和 BUSY 判定。调用方用 `finally` 关闭连接。跨进程探针须在整个测试窗口保留释放函数或数据库连接。Node 回收未被引用的连接也会释放事务。SIGKILL 后由另一进程重新取得同 inode，两个 Home 同时持锁。无需另写持有者文件和持久标记。

`apply` 和 `rollback` 进入状态读写前取锁，自动回退沿用同一持有期。归档解包、包身份和 schema 探针使用隔离的临时目录，子进程的 `CAFE_HOME` 也指向临时路径。准备进程退出后才由持锁的父进程把文件发布到实际 Home。Daemon 启停、重启和恢复仍走已有手工更新流程。手动进程的 detached launcher 可跨 updater 生命期，外部服务管理器也能接管或重启 daemon。B2 按启动实例和实际 job 身份协调这两条路径。单个 Home 锁覆盖不了两个 Home 指到同一 job 的情况。

Connector install 在发布目录、默认配置和 principal 之前取锁。继续按 manifest 名 `discord` 和现有环境开关选择自动安装。先解析来源目录的真实路径，再复制完整项目到隔离目录，保留 manifest、锁文件、项目 npm 配置和自带依赖。npm 的 cwd、prefix、临时目录及 CAFE_HOME 都指向暂存区，明确请求本地安装并禁用生命周期脚本。按 npm 自身的配置优先级查询有效缓存，查询禁日志与更新通知。外部缓存继续复用，Home 内的缓存和本次安装日志放在暂存区。真实临时根落在 Home 内时改用 Home 外的系统临时根。只有准备结束后才替换目标 Connector，并按现有方式写配置和 principal。准备失败沿用已有诊断与手动安装路径。SDK 链接仍在运行时准备之后。Connector remove 在目录状态读取、停止进程和撤销 principal 前取锁，直到清理结束。验证覆盖常规项目和来源目录别名的 npm 子进程生命周期。旧包、长期运行的外部 Connector、同用户主动改写 Home 的程序不在此互斥保证内。

备选方案有继续使用 `wx` 标记和让 Connector 走 daemon RPC。前者兼容旧 apply，但异常退出后的残留无法自动可靠辨认，旧 rollback 仍绕过。后者能进一步统一业务库写入口，但会改变离线安装的使用方式，服务升级阶段仍需独立的 Home 互斥。本片复用 sidecar，未来如有足够证据再把 principal 写入收归 daemon。

## 评审后的 B2 决定

首稿的简化状态机被独立评审阻断。端口健康消失无法证明写者退出。两个健康读数无法证明选中的包代际已接单。启动守卫如果同样拒绝恢复候选，显式向前安装无法启动。若启动前先清标记，普通进程又能提前打开 Store。`node:sqlite` 已有模块级 `backup()`，原本检查连接实例的方法得出了错误结论。

失败停写、精确实例就绪和无人接管应走完整的写权交接，沿用父规格的租约、持久许可、唯一候选实例、同实例就绪检查和按实况重入。先在隔离部署验证，生产启用还依赖双平台服务故障矩阵及旧同用户入口隔离。迁移完成后候选失败，保留现库、WAL 和原备份是验收条件，自动恢复旧快照仍禁止。B1b 首片不写 B2 状态、不改变升级失败处理，也不证明从备份到候选启动期间连续停写。

## 验收

- 由真实进程竞争同 Home、别名 Home 和不同 Home。进程被 SIGKILL 后，同 inode 可重取。验证旧锁保留及明确报错。
- 持锁期间，apply、rollback、Connector install/remove 拒绝且未创建业务目录或修改 principal。在线 daemon 的正常 Connector 安装、撤销和接单继续通过。
- 隔离真实包验证入口接线。以受控子进程在父进程被杀后继续完成准备任务，核对其写入限于临时 prefix，未创建目标目录、principal 或发布包路径。仅运行合成数据和临时 Home。
