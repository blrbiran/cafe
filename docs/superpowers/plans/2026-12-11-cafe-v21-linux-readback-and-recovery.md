# Cafe v21 Linux Service Readback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在既有作业锁内用 D-Bus 读回 Linux 有效启动参数与环境。

**Architecture:** `systemctl --user show` 读取状态、canonical unit ID 和来源。`busctl --user get-property` 读取同一标准本地用户 manager 的有效 `ExecStart` 和 `Environment`。核对定义与读回再继续既有作业流程。

**Tech Stack:** TypeScript、Vitest、systemd 用户 manager、busctl。

**Spec:** [v21 收口总纲 §4](../specs/2026-12-11-cafe-architecture-master-plan-v21-design.md#4-linux-结构化读回设计)。

## Global Constraints

- 协议 7、schema 12。保持既有作业锁、标准无会话时的脱管例外及持锁顺序。
- 读不准一律 `unknown`，不能据此启动另一个 daemon 或变更托管作业。
- 系统管理器的展示文本只作为状态读回。候选许可、恢复和启动闸门使用独立的 [B2 实现规格](../specs/2026-12-11-cafe-v21-b2-implementation-design.md)。

## Review Focus

1. 有空格的 node、包路径、Home 和额外空参数保留边界。
2. manager 错误、类型或记录数不符、歧义文本和别名拒绝。
3. source 缺失、未 reload 或 drop-in 不授予写操作。
4. `unknown` 无脱管 spawn，已证明归属其他 Home 的作业不会阻止本 Home 独立运行。
5. 重复引号转义不会二次解码，已验证的 macOS 行为照常。

---

### Task 1: 替换有效定义的展示文本解析

**Files:** `packages/cli/src/service-job.ts`、`tests/service-job.test.ts`。

**Interfaces:** `observeServiceJob(job, cafeHome, runner)` 的四态契约不变。有效定义 `ExecStart` 只收单条记录，执行路径须与 argv[0] 一致，支持的四元组与磁盘逐项对照。D-Bus 故障与 `systemctl` 无用户会话故障采用各自诊断。

- [x] 增加有效 argv、空对象与多记录、无定义来源、未知时零 spawn、旧格式完整消费、单遍转义和 canonical unit ID 的覆盖。
- [x] 通过有效定义适配器替换文本拆词。保留 per-process 超时与常态业务路径的调用范围。
- [x] 用真实 systemd 255 独立临时文件作业核对 active、精确 argv 和 Home、JSON 与类型文本一致及空参数漂移拒绝。老 busctl 本机不受支持选项的兼容分支以合成诊断触发，老发行版仍待实机复验。
- [x] 运行 `npx --no-install vitest run tests/service-job.test.ts tests/service.test.ts tests/service-job-lock.test.ts --maxWorkers=2` 与 `npm run typecheck`。
