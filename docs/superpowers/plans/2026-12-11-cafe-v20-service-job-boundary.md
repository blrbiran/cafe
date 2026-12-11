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

- [x] red：`install_and_restart_reject_wrong_home_before_any_shutdown` 对错误 Home 或未知身份断言未写 root 配置、未发 shutdown；`manager_start_failure_and_slow_start_never_spawn` 两种匹配作业结果均观察不到脱管进程；`uninstall_preserves_definition_when_stop_unverified`；`retarget_preserves_disabled_state_and_path`；`apply_rejects_foreign_job_before_drain_and_switch`；`apply_handles_failure_after_switch_without_fake_rollback`。保留原来的同 schema 健康回退与手动启动用例，另覆盖首次 install 和 `--dry-run` 无副作用。已由 `tests/service.test.ts`、`tests/service-job.test.ts`、`tests/update.test.ts` 覆盖；`installManagedService` 的 hook 顺序另有单测。
- [x] 跑 `npx --no-install vitest run tests/service.test.ts tests/service-job-lock.test.ts tests/update.test.ts --maxWorkers=2`，确认新断言命中旧缺口。
- [x] 锁内绑定预检、写入与服务操作。`install --root` 归属检查在写前；现有实例身份与租约足以证明已停写才继续。仅 “absent” 启动 detached；在 `ensureDaemon` 等到预算用完后显式报未验证。`apply`/`rollback` 在已有 Home 锁中进入作业锁，读回后才停服务或换 `current`，对已发生的外部效果走现有失败处理与状态读回，不用 `throw` 跨过恢复判定，不伪装已具备 B2 停写。Unix 上未证实停止即不改写定义；区分原先启用、运行和重启策略。
- [x] 上述相关测试、`npm run typecheck` 全绿；在真实 `launchd` / `systemd --user` 的可抛弃 job 分别运行两个不同 Home，加入保留禁用状态、故障下注入、进程退出重取锁实况。集成用真实 Cafe 发布包，不能只用合成 sleep job 或 mock 代替。Linux 实包已跑通 install → 另一 Home 被 foreign 拒绝且原实例仍健康 → uninstall 读回 not-found；macOS 的作业语义由读回单测和上一轮实包作业探针覆盖，未在真实账号上安装单元。
- [x] 独立代码评审完成；合入前 `npm test` 一次且零真实失败。先展示 staged diff，再提交本两任务共同交付的产物（不单独发布未接线的适配器）；不得移除未获授权的旧作业。#319 保持进行中。评审的调用端阻断项已修；全量门禁见交接。

### 后续顺序（不在本计划的生产交付范围）

作业边界之后，先在可抛弃的两个 OS 运行身份下验证旧真实包和 headless 工作目录可用性；补候选启动阶段的全部副作用清单与控制连接证据，再按 B 父规格实现一次性交接。老包隔离和两个平台覆盖未取得前，不注册生产 Home、不解锁托管路径。