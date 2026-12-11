# Cafe 架构演进总纲 v21（收口版）

#319，接续 [v20](2026-12-10-cafe-architecture-master-plan-v20-design.md) 与 Round 112。协议 7、schema 12 不变。本文只记录剩余范围、完成定义与本轮用户决定，不复制 v20 的权威边界、不重开 §5 冻结表。

## 1. 本轮用户决定

- **B2 首版只覆盖已证隔离的部署。** 受控安装器登记 + 专用运行身份/专用作业；现有同 UID 安装继续走受监督的更新路径，并在 CLI 与文档中明确标注没有 B2 保证。不做自动身份迁移。同账号旧安装迁移另立 issue，不作为 #319 的完成条件。
- **冻结以下候选，不再细抠。** 理由：收益已被证低于风险与回归面，或属于真实覆盖 / 现场证据；继续投入会挤占 B2 与正确性工作。
  - 展示列表/快照的短滞后：继续不启用（同步读保持）。
  - Connector 迟到报告：延期，待 #319 关闭后单独排期（已有独立持久投递设计边界）。
  - 残余规则去重（Bearer、owner key、错误文案、connector 状态解析、事件描述等 2–4 份副本）：只在新变体出现时处理，不为去重单独立项。
  - 测试继续压缩：停止。已到真实覆盖边界，剩余价值在夹具共享，不再追比例。
  - 大文件（`daemon.ts`、`protocol/index.ts` 等）按行数拆分：停止。只在真实改动时按决策归属顺手提取。
  - 低收益写侧优化（频道 TEMP、窄 JSON、索引微调、COMMIT 调度等）：停止，维持 v20 §5。
  - 真实第二台 Host 长期收敛：属现场验证，不属编码交付。

## 2. #319 的完成定义

三条全过即关闭 #319，其余转入独立 issue：

1. **Linux 有效 `ExecStart` 结构化读回落地。** 从 D-Bus 性质读回 argv，不再从展示文本拆词；读不准报「不可验证」，不冒充缺失、不回退手动启动；在隔离 Linux 用真实 unit 文件与暂态 unit 分别取证（前者可判 `owned`，后者只证明 `unknown` 分支）。
2. **B2 在隔离部署上的故障矩阵过门。** 一次候选许可、同实例就绪、激活回执/断线竞态、迁移失败停写保库、旧包身份隔离。真实 `launchd` 与 `systemd --user` 各自过门才宣称该平台支持。先完成一个平台的隔离验收可限定首版支持范围。#319 关闭前仍保留原定 macOS 和 Linux 双平台矩阵。
3. **受控部署登记与实证据。** 受控安装器能关联 Home 稳定身份、OS 运行主体、真实作业与权威根；至少一个平台完成真实包候选交接。

不在完成定义内：同 UID 旧安装迁移（建议外部台账新增 issue「现有同 UID 安装迁移到受控运行身份」，外部台账只读，由用户转发）、Connector 迟到报告、展示短滞后、真实第二台 Host 长期观察。

## 3. 剩余工作与顺序

1. **Linux 结构化读回（本片）。** 设计见 §4；完成后更新作业边界计划与 handoff。
2. **B2 实现规格。** 只对隔离部署启用；覆盖一次许可、同实例就绪、激活回执/断线、迁移失败保库、双 OS 旧包隔离。先独立评审，再写 plan、分片实现。
3. **收口。** 全量门禁、平台实证据、handoff 与外部台账建议；满足 §2 即关 #319。

## 4. Linux 结构化读回设计

**现状与缺陷。** `systemctl show -p ExecStart` 返回展示文本。实测 systemd 255：

```text
ExecStart={ path=/bin/sh ; argv[]=/bin/sh /tmp/cafe probe/watch.sh arg one  ; ... }
```

带空格的参数与相邻参数无法区分，空参数直接消失。`packages/cli/src/service-job.ts` 原实现按空白拆词，会误判 argv 漂移或把不同定义当作相等。

**兼容性。** systemd 255 的 JSON 和类型化性质文本已实机验证。只有 busctl 明确不认识 `--json=short` 时尝试类型文本。旧发行版未实机验收。无法读回的平台返回不可验证。

**读取。** 新适配器 `readLinuxEffective(job, runner)`，与 `readManager` 共用 runner：

- 一次 `busctl --user --json=short get-property org.freedesktop.systemd1 <unitPath> org.freedesktop.systemd1.Service ExecStart Environment`，输出为**每性质一行 NDJSON**。实测：
  - `{"type":"a(sasbttttuii)","data":[["/bin/sh",["/bin/sh","/tmp/cafe probe/watch.sh","arg one",""],false,…]]}`
  - `{"type":"as","data":["CAFE_HOME=/tmp/cafe home","PATH=/usr/bin:/bin"]}`
- 回退**仅当** stderr 是本地选项解析器明确报告未知 `--json`（即该 busctl 不认识这个开关）。`Failed to connect to bus`、对象/权限错误都不回退，直接不可验证。
- 性质文本语法（总量校验，解析失败即不可验证，绝不截取前缀）：
  - `a(sasbttttuii) <条数> <可执行路径> <argv 数> <argv…> <8 个标量>`；要求 `条数 == 1`、token 总数恰好 `4 + argv 数 + 8`。
  - `as <条数> <值…>`；要求 token 总数恰好 `2 + 条数`。
  - 其他类型行、数量不符、引号未闭合 → 不可验证。
- **转义只解码一遍。** 属性文本与磁盘定义采用窄语法，支持双引号、反斜杠和可验证的 ASCII 转义。`\\x41` 保留为字面量 `\x41`。旧文本若带未支持的字节转义，按不可验证处理。磁盘侧只认 `[Service]` 内受支持的定义，不读续行或外部环境设置。用于归属的 Home 和执行路径必须是绝对字面路径；`$` 或 `%` 可能被 systemd 展开，即使读回相同也不授权。
- **判定顺序。** 先判归属再看参数：双方 Home 都已知且一致且等于本 Home 才继续比较 argv；属于其他 Home 的作业**即使参数漂移也判 `foreign`**，不阻止本 Home 手动启动。
- **完整向量。** loaded 的 argv 必须与磁盘定义同长同值，且恰为 `node + cafe.js + daemon run` 四元向量；否则 `unknown`（与 macOS 同一段比较代码）。
- **Environment** 以 D-Bus 列表为准（保留空格、`=`、重复键后者生效），不再读 `systemctl show` 的 `Environment` 文本。磁盘侧 `Environment=` 用同一 tokenizer；引号未闭合判定义不可读。
- **来源一致性。** 两个平台都要求 manager 的有效来源（launchd `path`、systemd `FragmentPath`）存在且 canonical 等于定义文件；暂态/runtime unit 没有来源 → `unknown`。
- **单元对象路径。** `/org/freedesktop/systemd1/unit/` + 单元名逐字节转义：ASCII 字母与非首位数字保留，其余写成 `_xx`（小写十六进制）。`systemctl show` 须返回确切 `Id`，并完整返回 PID、状态、来源、drop-in 和 reload 证据；两次读取限于标准本地用户 manager。仅有 systemd private socket、缺少用户 session bus 的环境不授予已加载作业的结构化读回。对象不存在时 busctl 可能返回空数组且 exit 0，按空 argv 判不可验证。
- **预算。** 读回在服务作业锁内最多 3 个子进程（`systemctl show` + 1–2 次 busctl），每个 `defaultRunner` 超时 5 s；超时即不可验证，不重试成其他结论。

**不可验证的后果。** `unknown` 拒绝托管 install/start/restart/retarget/uninstall 与 `update apply|rollback`，**也拒绝脱管 spawn**；只有`absent`、`foreign`，或明确无用户会话的 Linux 独立运行（标准 socket 与定义均缺失）才允许手动启动。命令返回缺失的读回证据，供排查目标作业。

## 5. B2 实现规格的边界（下一步）

沿用 [B2 上线边界](2026-12-11-cafe-v20-b2-rollout-design.md) **§1–§3**（含登记与「注册冲突即诊断停写、不降级普通启动」）与 [B 父规格](2026-12-10-cafe-v20-b-managed-update-design.md) 的锁、阶段、一次领取与回执；不复制状态机、不改协议/schema/Store 事务。只对已证隔离的部署启用；未登记安装维持受监督维护路径并明确无 B2 保证。

**持久控制面。** 具体文件位置、登记锚点、候选联合验证与租约移交见 [B2 实现规格](2026-12-11-cafe-v21-b2-implementation-design.md)。

**不允许半截发布（沿用 v20 §8）。** 任何生产切片不得在缺少「一次许可、候选领取、激活回执、断线竞态、恢复/接管」同一发布的情况下改变普通启动行为；不得持久化一个没有任何操作能完成的状态。允许的开发顺序是先隔离演练或非生产开关，再一次性启用。

**B2 期间读回变为 `unknown`。** 保持已持久化的停写/许可/`recovery_required`，不清除、不脱管 spawn、报告缺失证据；下一次合法维护调用重新接管。

## 6. 验证与证据

- Linux 读回通过单测，并在隔离 systemd 255 运行临时文件作业，核对有效来源、带空格的 argv/Home、JSON 与类型文本的一致性和空参数漂移拒绝。老系统的选项错误为合成测试。
- B2 的回执跨进程验证先使用合成记录。产品验收仍要求真实候选实例、同一 boot 的监听及接单证据、权限隔离、断线接管和迁移后保库。
- 候选失败时检查旧包 schema 和按 PID 核对健康的探索已从交付代码移出。候选可能绕过 CLI 级标记，独立 HTTP 快照也没有 boot 绑定。完整 B2 实现通过租约和同实例控制连接解决。

## 7. 独立评审处置

作业评审固定了类型文本语法、脱管例外、来源完整性和禁止半截发布四项。兼容分支保留明确的老选项诊断，实机版本范围按现有证据陈述。B2 的独立评审要求真实监听、资源关闭验证、Home 外登记、loopback 隔离、原生停机证明和包能力声明，实施合同和首个试验计划分别记录在对应文档。
