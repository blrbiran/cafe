# Cafe v21 B2 Control Record Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在隔离目录钉住写者租约和控制记录跨进程发布的关系，为 B2 协调器提供可重复的故障用例。

**Architecture:** 用现有 daemon 写者租约运行两个本机进程。夹具以测试专用记录模拟激活操作，在同目录创建独占临时文件、同步文件、换指针、同步目录。父进程按确定性断点中止首个进程，重新持租约读回。后续生产实现替换夹具发布函数后复用同一断点用例。

**Tech Stack:** TypeScript、`node:fs`、`node:sqlite` sidecar、Node 子进程、Vitest。

**Spec:** [B2 实现规格 §2–4](../specs/2026-12-11-cafe-v21-b2-implementation-design.md)。

## Global Constraints

- 使用临时 Home 和合成内容。协议 7、业务 schema 12。夹具只在测试路径运行。
- 断点用同步读回和进程退出建立因果关系。进程被杀证明重入语义，断电持久性需要另一类证据。
- 正常许可和激活回执在同一文件发布。阶段推进、登记、候选身份和启停接线另验。

## Review Focus

1. rename 前中断，旧完整记录继续可读。
2. rename 后目录同步前中断，下一进程重新同步目录并读回匹配回执。
3. 已同步且 ACK 尚未发送时中断，重新取租约仍可辨别提交。
4. 首个进程活着时，第二个进程无法取得同一租约。
5. 每个用例只操作自己的临时目录和子进程。

---

### Task 1: 实进程停在指定发布步骤

**Files:**
- Create: `tests/fixtures/b2-record-writer.ts`
- Create: `tests/b2-record-publication.test.ts`
- Modify: `vitest.config.ts`，把该测试归入 `PROCESS_TESTS`。

**Interfaces:** `node tests/fixtures/b2-record-writer.ts <home> <before-rename|before-directory-sync|before-ack>`。文件为 `maintenance/state.json`，父进程初始化为 `{ phase: "claimed", bootId: "candidate" }`。候选发布 `{ phase: "normal", receipt: { bootId: "candidate" } }`。子进程停在指定断点，并以单行断点名告知父进程，持有 `acquireWriterLease(home)`。

- [x] 写跨进程 Vitest。三个用例等待实际断点后，断言租约忙，杀夹具、等待退出、重新取得原租约并读回。读回应分别为 `claimed`、同步目录后可重读的 `normal`、`normal`，涉及提交的两条须核对同一 boot ID。
- [x] 运行 `npx --no-install vitest run tests/b2-record-publication.test.ts --maxWorkers=2`，确认缺少夹具时失败。
- [x] 实现夹具。使用独占创建和文件 fd，写后 `fsyncSync(fd)`。同步文件后以 `renameSync` 置换。打开目录同步后才进入 ACK 断点。断点使用 stdout 同步写和带上限的 `Atomics.wait`。
- [x] 同一命令三个用例全绿，typecheck 通过。注入文件或目录同步错误、读取损坏登记、旧凭证重放和真实候选接权留在生产控制记录阶段。

### 继续实施的依赖顺序

1. 实作受控登记锚点与具备认证的管理传输，通过旧 UID、实际作业与 headless 预检。可与可信包能力探针、不可变代际及 SQLite 备份分开验证。
2. 能够独占并保留租约时才迁移协调器，先纯状态表与重入，再接一次许可、候选启动、真实监听和接单闸门。以真实握手取代本片夹具的合成 `bootId`。
3. 串联激活和回执，验证两个进程中止点、待启动作业、迁移失败、向前恢复及兼容回退。拿到可验的单平台发行包矩阵后才登记该平台。
