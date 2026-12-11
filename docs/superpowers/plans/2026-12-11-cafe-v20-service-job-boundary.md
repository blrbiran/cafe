# Cafe v20 合作服务作业边界 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让同一用户服务作业上的新版 install/uninstall/start/restart/retarget 按同一身份串行并检查 Home 归属，不在错误时开第二条启动路径。

**Architecture:** 继续使用固定作业名，平台读回负责把有效定义和安装文件组合为有区分的结果。服务操作共用一个持锁边界；调用端在改变配置、运行实例或 `current` 之前消费其结果。这个切片不承担 B2 候选启动许可或旧包的权限隔离。

**Tech Stack:** TypeScript、`node:sqlite` sidecar、Vitest、`launchctl`、`systemctl --user`。

**Spec:** [B2 上线边界 §1 合作服务入口](../specs/2026-12-11-cafe-v20-b2-rollout-design.md#合作服务入口是可独立交付的改进)；沿用 [B 父规格](../specs/2026-12-10-cafe-v20-b-managed-update-design.md) 的权威边界。

## Global Constraints

- 协议 7、schema 12；不迁移现有单位、目录、启用状态、PATH，不启动 B2，不改 Store 或 Order 提交。
- 持锁顺序 Home 维护 → 服务作业 → daemon 租约；已持锁方法不再次获取同一锁。常规 Order 不查询服务管理器。
- macOS 保留 `gui/<uid>/dev.cafe.daemon`；Linux 保留标准用户 manager 的 `cafe.service`。生产不把进程环境中的 `HOME`、`CAFE_HOME`、unit/plist 文件路径当作作业锁身份。服务管理器未知/不可读不是缺失。
- 允许无本 Home 作业且端点归属明确的手动运行维持现状；存在匹配作业但无法加载、启动或读回，不允许脱管回落。命令超时必须受上层预算约束。
- 迁移后失败停写、双主体旧包隔离和候选恢复另验；不要让本片制造一个普通启动和恢复候选互相阻塞的 B2a 状态。

## Review Focus

1. 磁盘定义属于 A、manager 有效定义属于 B：不需要猜谁对，拒绝，二者原样（Task 1）。
2. 同一 manager、两个 Home 即使有不同启动 `HOME`：同一锁；别名 Home 等价（Task 1）。
3. 已安装但禁用、未加载，或启动成功后迟迟无健康响应：不能算作无作业或 spawn 脱管（Task 2）。
4. 错误端口返回健康但 Home 不符，`daemon install --root` 和 `daemon restart` 不得写配置或关停（Task 2）。
5. `switchCurrent` 后作业错误、可能已有实例与数据库变更：结果不能宣称回退成功，不以替换旧快照或未验证的第二个启动作为修复（Task 2）。

---

### Task 1: 用真实平台数据钉住作业读回与锁

**Files:** `packages/cli/src/service.ts`；仅在能清楚分出读回职责时新建 `packages/cli/src/service-job.ts`；`tests/service.test.ts` 与独立的跨进程 `tests/service-job-lock.test.ts`（列入 `vitest.config.ts` 的 `PROCESS_TESTS`）。

**Interfaces:** `withServiceJob<T>(job: ServiceJob, body: (locked: LockedServiceJob) => Promise<T>): Promise<T>`；`locked.inspect(cafeHome: string): ServiceJobObservation`，返回 `kind: "absent" | "owned" | "foreign" | "unknown"` 的 tagged union，`owned` 包含有效和持久路径、规范 Home、实际 bin、node、PATH、启用/载入及当前进程状态。`foreign` / `unknown` 含面向人的诊断，不含授权 token。调用方拿不到可假冒已持锁的生产构造器。

- [x] 获取开发机与 Linux 隔离作业实况。见 [Round 110 证据](../specs/2026-12-11-cafe-v20-b2-rollout-design.md#5-round-110-双平台实进程证据仍不是-b2-验收)：已区分禁止写操作时的 manager 不可达、manager 可达但缺作业、磁盘已装但停用、值仍过时、运行和停止后状态；未改生产 job。macOS `bootout` 不是停写证据（解除仍须读回作业与原租约）；Linux `NeedDaemonReload=yes` 时已有有效状态不可冒充新磁盘状态。后续测试所需最小 fixture 将这些合成输出内联到对应测试，不能把真实环境秘密纳入。
- [ ] 将实际输出归一化为窄的测试输入；macOS `launchctl print` 的“不存在”需要先证明 manager domain 可读；Linux 配置还要取有效单元路径、drop-in、环境和 manager 失败类型。对没有取得样本的自定义定义保留 `unknown`。旧模板语法不变。
- [ ] 编写 red 用例：`loaded_and_disk_disagree_is_unknown` 两种不一致皆 `unknown`；`disabled_or_unloaded_definition_is_not_absent` 仍 `owned` 且原启用标志保留；`manager_error_is_not_absence` 不会被 `ENOENT` 磁盘结果盖掉；`home_alias_is_same_owner`，`jobs_are_not_keyed_by_cafe_home_or_environment_home`，`competing_process_can_reacquire_original_inode_after_exit`。
- [ ] `npx --no-install vitest run tests/service.test.ts tests/service-job-lock.test.ts --maxWorkers=2`：新增断言先红。复用 sidecar 原语，锁位置以 OS 帐号信息、受支持的 manager 和作业确定；真实服务前缀与测试 prefix 显式隔离。锁内读写分开，不创建永久无消费者的适配器：和 Task 2 一并晋级生产。
- [ ] 同一命令全绿；在真实 macOS/Linux 合成作业分别验证读回，无 Home 和现有 Cafe job 变更。

### Task 2: 串联调用端，不暴露半替代路径

**Files:** `packages/cli/src/service.ts`、`packages/cli/src/context.ts` (`ensureDaemon`)、`packages/cli/src/groups/daemon.ts` (`install|uninstall|restart`)、`packages/cli/src/update.ts` (`apply|rollback`)；`tests/service.test.ts`、`tests/update.test.ts` 与已存在的 daemon CLI/归属测试。

**Interfaces:** 复用 `LockedServiceJob.inspect`；服务 manager 的 `start`/`install`/`uninstall`/`retarget` 接收已成功的观察凭证且在同一个 `withServiceJob` 生命周期内执行。普通调用方只在 `absent` 确认后创建脱管启动；`unknown` 和 `foreign` 给显式消息。真实 manager 的错误类型不转成 `absent`。

- [x] red→green：`install_and_restart_reject_wrong_home_before_any_shutdown`、`manager_start_failure_and_slow_start_never_spawn`、`uninstall_preserves_definition_when_stop_unverified`、`retarget_preserves_disabled_state_and_path`、`apply_rejects_foreign_job_before_drain_and_switch`、`apply_handles_failure_after_switch_without_fake_rollback`。同 schema 健康回退、手动启动、首次 install 与 `--dry-run` 保留。另新增：确认属于其他 Home 的作业不阻止本 Home 手动启动；重启验证 PID 更换；端口上的 daemon homeId 必须属于本 Home；manager 不可读且无定义文件时才允许手动。
- [x] 观察新增断言红→绿并跑 `npx --no-install vitest run tests/service.test.ts tests/service-job.test.ts tests/service-job-lock.test.ts tests/update.test.ts tests/maintenance-lock.test.ts --maxWorkers=2`：36 项通过；CLI 两项回归与 ownership 8 项另过。
- [x] 锁内绑定预检、写入与服务操作。`install --root` 归属检查在写前；停写后要求 daemon 写者租约释放才写配置、备份或换 `current`；`ensureDaemon` 托管启动无健康响应时显式报错而不 spawn；`apply`/`rollback` 在 Home 锁内进入作业锁，健康与目标绑定本 Home。未证实停止即不改写定义；Linux 停机中按运行处理；原先禁用但运行中的 unit 更新后显式启动而不启用。仍存普通启动检查到 spawn 的锁隙。
- [x] 真实平台：隔离 Linux 最终实包通过 install → 另一 Home 被 foreign 拒绝且原实例健康 → uninstall 读回 not-found，以及无托管作业的首次 apply（候选 `daemon run`，协议 7/schema 12）。macOS 仅读回单测与上轮临时作业探针，未在真实账号安装单元；未核对 macOS 参数列表。
- [x] 合入前在最终工作树跑全量且零真实失败：367 文件、2,173 通过、2 跳过、0 真实失败、0 间歇，exit 0。独立评审的 High 项已逐条处置；剩余 macOS 参数、启动锁隙与完整 B2 仍在本计划之外。代码本地合入、未推送；在剩余边界验收前不把作业互斥或 B2 标为完成。

### Round 112 补充：启动临界区与原生 argv

- [x] 普通启动统一由 `startOrRunDaemon` 决策，作业锁覆盖读回、托管启动或调用同步 spawn。测试分别在读回和 spawn 时取得竞争锁应报忙；外部已持锁时不发 manager 查询。健康等待和 spawn 至子进程领租约的交接分别验收，不扩大本片承诺。
- [x] macOS 用实际 `launchctl print` 的结构缩进读全量 `arguments`，保留空值、首尾空格。支持的四参数向量要与 plist 全等；真实临时 Cafe 作业验证匹配、定义漂移拒绝与卸载后租约重取，不改固定作业。已加载但缺定义，不得退回手动启动。
- [x] Linux 旧版与 systemd 257 的明确无用户 bus 兼容只通向普通脱管启动，需要标准会话、两个默认 socket 及定义均缺失，不把不可读改叫 `absent`；在隔离 Linux 实证非标准输运不可达不会 spawn。最终 `npm test` 367 文件、2,184 通过、2 跳过。
- [x] Round 113 通过 D-Bus 结构化读取 Linux 有效 `ExecStart` 和 `Environment`，歧义判不可验证。原生 systemd 255 临时文件作业通过精确读回及空参数漂移拒绝。旧版选项错误用合成夹具，旧发行版实机未验。见 [v21 §4](../specs/2026-12-11-cafe-architecture-master-plan-v21-design.md#4-linux-结构化读回设计)。

### 后续顺序（不在本计划的生产交付范围）

作业边界之后，先在可抛弃的两个 OS 运行身份下验证旧真实包和 headless 工作目录可用性；补候选启动阶段的全部副作用清单与控制连接证据，再按 B 父规格实现一次性交接。老包隔离和两个平台覆盖未取得前，不注册生产 Home、不解锁托管路径。