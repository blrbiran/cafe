# Cafe v20 B1 写入入口收敛

#319 · Round 107 · 协议 7，schema 12。继承 [B 托管升级设计](2026-12-10-cafe-v20-b-managed-update-design.md)。

## B1a：生产 Supervisor 借用 daemon Store

`runDaemon` 先拿 daemon 租约，Daemon 打开 Store 并迁移状态。生产组装遗漏已有的 `store` 参数，Supervisor 因此打开第二个连接并调用相同迁移。建议传入 `daemon.store`，归还连接关闭责任给已经持有租约的运行入口。保留独立构造在隔离测试的用法。两个 Store 虽保留原提交交互，但会重复打开库；延后整个 B2 后再改会把基础写入口混在关键换包路径。

启动、授权与恢复行为不变。共享之后 `Store.durably` 可先提交当前事件组，但禁止在未释放的事务体内执行。评审须查需要触碰持久状态的 Supervisor 入口、同连接 `durably` 语义和失败清理。不放宽 durable 写或把外部效果移到提交之前。正常及失败关闭仍由 `runDaemon` 执行 Supervisor → daemon Store → 释放租约。独立生产 Supervisor 不是支持入口，未来若引入，必须参与维护协议。

验收：生产入口只有一个 Store，并在关闭后可重新启动取得其租约。相关状态迁移、写作用域、事务回滚、Supervisor 启停与正在进行的订单回归。真实发行包在隔离 Home 恢复已保存的 Supervisor 状态，再停止并重启。若调用路径进入未释放的 savepoint 导致现有功能退化，则拆开该边界再实施，不能回避持久化承诺。

## B1b：共用 Home 变更锁

[Round 108 首片](2026-12-11-cafe-v20-b1b-b2a-maintenance-lock-design.md)接入新版本 Connector 安装/移除和 apply/rollback，复用 daemon 租约的 SQLite sidecar 锁原语。锁以规范 Home 定位，日常在线 Connector 管理仍可用。包准备在临时目录进行，发布由持锁父进程完成。旧 `update.lock` 保留且报出路径。已知缺口包括旧同用户入口、服务管理器固定 job、detached launcher，以及 B2 的持续停写、启动实例绑定、迁移失败接管。
